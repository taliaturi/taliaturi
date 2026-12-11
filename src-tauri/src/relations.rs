use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

use mongodb::{
    bson::{doc, spec::ElementType, Bson, Document},
    Database,
};
use serde::Serialize;
use tauri::State;

use crate::{client_for, schema::type_name, server_errors, AppState};

// The relations between the collections of a database, for a diagram. MongoDB records none, so they
// are found from the data: a field whose values are the _id of documents of another collection
// refers to it. Views add the collection they show and the ones their $lookup stages join.

const MAX_COLLECTIONS: usize = 60;
const SAMPLE: i64 = 100;
// Values of a field tried against the _id of the other collections.
const PROBES: usize = 20;
const SHOWN_FIELDS: usize = 12;
const MAX_DEPTH: usize = 3;
const BUDGET: Duration = Duration::from_secs(30);
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldSummary {
    name: String,
    // The most frequent type, as $type names it.
    kind: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionBox {
    name: String,
    // "collection" or "view"
    kind: String,
    documents: Option<u64>,
    fields: Vec<FieldSummary>,
    // Fields found but not shown.
    more_fields: usize,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relation {
    from: String,
    // The field holding the reference, or "viewOn" and "$lookup" for views.
    field: String,
    to: String,
    // "reference", "view" or "lookup"
    kind: String,
    // For references: values found as an _id there, out of those tried.
    matched: usize,
    tried: usize,
    // True when the field holds arrays of references: one document to many.
    many: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagram {
    collections: Vec<CollectionBox>,
    relations: Vec<Relation>,
    // True when the time ran out or there were too many collections to look at all of them.
    partial: bool,
}

// A field that may hold references, with values of it from the sample.
#[derive(Debug, Default)]
struct Candidate {
    values: Vec<Bson>,
    in_array: bool,
}

// "customerId", "customer_id", "customerRef", and lists such as "productIds" are named like references.
pub fn named_like_reference(field: &str) -> bool {
    let last = field.rsplit('.').next().unwrap_or(field);
    let lower = last.to_lowercase();
    last != "_id"
        && (["_id", "_ids", "ref", "refs"].iter().any(|end| lower.ends_with(end))
            || ["Id", "ID", "Ids", "IDs"].iter().any(|end| last.ends_with(end) && last.len() > end.len()))
}

fn could_refer(field: &str, value: &Bson) -> bool {
    match value.element_type() {
        ElementType::ObjectId => true,
        ElementType::String | ElementType::Int32 | ElementType::Int64 | ElementType::Binary => named_like_reference(field),
        _ => false,
    }
}

fn gather(document: &Document, prefix: &str, depth: usize, types: &mut BTreeMap<String, BTreeMap<&'static str, u32>>, candidates: &mut BTreeMap<String, Candidate>) {
    for (key, value) in document {
        let path = if prefix.is_empty() { key.clone() } else { format!("{prefix}.{key}") };
        if depth == 0 {
            *types.entry(path.clone()).or_default().entry(type_name(value)).or_default() += 1;
        }
        match value {
            Bson::Document(inner) if depth < MAX_DEPTH => gather(inner, &path, depth + 1, types, candidates),
            Bson::Array(items) => {
                for item in items.iter().take(PROBES) {
                    match item {
                        Bson::Document(inner) if depth < MAX_DEPTH => gather(inner, &path, depth + 1, types, candidates),
                        other if could_refer(&path, other) => {
                            let candidate = candidates.entry(path.clone()).or_default();
                            candidate.in_array = true;
                            if candidate.values.len() < PROBES && !candidate.values.contains(other) {
                                candidate.values.push(other.clone());
                            }
                        }
                        _ => {}
                    }
                }
            }
            other if path != "_id" && could_refer(&path, other) => {
                let candidate = candidates.entry(path.clone()).or_default();
                if candidate.values.len() < PROBES && !candidate.values.contains(other) {
                    candidate.values.push(other.clone());
                }
            }
            _ => {}
        }
    }
}

pub fn field_summaries(types: &BTreeMap<String, BTreeMap<&'static str, u32>>, order: &[String]) -> (Vec<FieldSummary>, usize) {
    let fields: Vec<FieldSummary> = order
        .iter()
        .filter_map(|name| {
            let kinds = types.get(name)?;
            let kind = kinds.iter().max_by_key(|(_, count)| **count).map(|(kind, _)| kind.to_string())?;
            Some(FieldSummary { name: name.clone(), kind })
        })
        .collect();
    let more = fields.len().saturating_sub(SHOWN_FIELDS);
    (fields.into_iter().take(SHOWN_FIELDS).collect(), more)
}

// A reference holds when most of the values tried are an _id of the other collection.
pub fn holds(matched: usize, tried: usize) -> bool {
    tried > 0 && matched * 2 >= tried && matched >= 1
}

// The collections a view's pipeline joins with $lookup, $graphLookup or $unionWith.
pub fn joined_by(pipeline: &[Bson]) -> Vec<String> {
    let mut joined = Vec::new();
    for stage in pipeline.iter().filter_map(Bson::as_document) {
        for (operator, body) in stage {
            let target = match (operator.as_str(), body) {
                ("$lookup" | "$graphLookup", Bson::Document(body)) => body.get_str("from").ok(),
                ("$unionWith", Bson::String(name)) => Some(name.as_str()),
                ("$unionWith", Bson::Document(body)) => body.get_str("coll").ok(),
                _ => None,
            };
            if let Some(target) = target {
                if !joined.iter().any(|known| known == target) {
                    joined.push(target.to_string());
                }
            }
            if let Some(Bson::Array(inner)) = body.as_document().and_then(|body| body.get("pipeline")) {
                for name in joined_by(inner) {
                    if !joined.contains(&name) {
                        joined.push(name);
                    }
                }
            }
        }
    }
    joined
}

async fn listing(database: &Database) -> Result<Vec<Document>, String> {
    let reply = match database.run_command(doc! { "listCollections": 1, "authorizedCollections": true, "nameOnly": false }).await {
        Ok(reply) => reply,
        // A user allowed only some collections gets their names and kinds, not what a view reads.
        Err(error) if server_errors::is_unauthorized(&error) => database
            .run_command(doc! { "listCollections": 1, "authorizedCollections": true, "nameOnly": true })
            .await
            .map_err(|_| server_errors::describe("list the collections", &error))?,
        Err(error) => return Err(server_errors::describe("list the collections", &error)),
    };
    let batch = reply.get_document("cursor").and_then(|cursor| cursor.get_array("firstBatch")).map_err(|error| error.to_string())?;
    let mut entries: Vec<Document> = batch
        .iter()
        .filter_map(Bson::as_document)
        .filter(|entry| entry.get_str("name").is_ok_and(|name| !name.starts_with("system.")))
        .filter(|entry| matches!(entry.get_str("type"), Ok("collection" | "view")))
        .cloned()
        .collect();
    entries.sort_by(|a, b| a.get_str("name").unwrap_or_default().cmp(b.get_str("name").unwrap_or_default()));
    Ok(entries)
}

#[tauri::command]
pub async fn relation_diagram(state: State<'_, AppState>, connection_id: String, database_name: String) -> Result<Diagram, String> {
    let database = client_for(&state, &connection_id)?.database(&database_name);
    let started = Instant::now();
    let entries = listing(&database).await?;
    let mut partial = entries.len() > MAX_COLLECTIONS;

    let mut boxes = Vec::new();
    let mut relations = Vec::new();
    let mut candidates_of: Vec<(String, BTreeMap<String, Candidate>)> = Vec::new();

    for entry in entries.iter().take(MAX_COLLECTIONS) {
        let name = entry.get_str("name").unwrap_or_default().to_string();
        let kind = entry.get_str("type").unwrap_or("collection").to_string();
        let options = entry.get_document("options").ok();

        if kind == "view" {
            if let Some(source) = options.and_then(|options| options.get_str("viewOn").ok()) {
                relations.push(Relation { from: name.clone(), field: "viewOn".into(), to: source.to_string(), kind: "view".into(), matched: 0, tried: 0, many: false });
            }
            let pipeline = options.and_then(|options| options.get_array("pipeline").ok()).cloned().unwrap_or_default();
            for target in joined_by(&pipeline) {
                relations.push(Relation { from: name.clone(), field: "$lookup".into(), to: target, kind: "lookup".into(), matched: 0, tried: 0, many: false });
            }
            boxes.push(CollectionBox { name, kind, documents: None, fields: Vec::new(), more_fields: 0 });
            continue;
        }

        let collection = database.collection::<Document>(&name);
        let mut types: BTreeMap<String, BTreeMap<&'static str, u32>> = BTreeMap::new();
        let mut order: Vec<String> = Vec::new();
        let mut candidates = BTreeMap::new();

        if started.elapsed() < BUDGET {
            if let Ok(mut cursor) = collection.aggregate([doc! { "$sample": { "size": SAMPLE } }]).await {
                while let Ok(true) = cursor.advance().await {
                    if let Ok(document) = cursor.deserialize_current() {
                        for key in document.keys() {
                            if !order.contains(key) {
                                order.push(key.clone());
                            }
                        }
                        gather(&document, "", 0, &mut types, &mut candidates);
                    }
                }
            }
        } else {
            partial = true;
        }

        let (fields, more_fields) = field_summaries(&types, &order);
        let documents = collection.estimated_document_count().await.ok();
        boxes.push(CollectionBox { name: name.clone(), kind, documents, fields, more_fields });
        candidates_of.push((name, candidates));
    }

    let targets: Vec<String> = boxes.iter().filter(|entry| entry.kind == "collection").map(|entry| entry.name.clone()).collect();
    'sources: for (source, candidates) in &candidates_of {
        for (field, candidate) in candidates {
            for target in &targets {
                if started.elapsed() > BUDGET {
                    partial = true;
                    break 'sources;
                }
                // A collection's documents referring to others of the same collection, such as a manager, count too.
                let matched = database
                    .collection::<Document>(target)
                    .count_documents(doc! { "_id": { "$in": candidate.values.clone() } })
                    .max_time(LOOKUP_TIMEOUT)
                    .await
                    .unwrap_or(0) as usize;
                if holds(matched, candidate.values.len()) {
                    relations.push(Relation {
                        from: source.clone(),
                        field: field.clone(),
                        to: target.clone(),
                        kind: "reference".into(),
                        matched,
                        tried: candidate.values.len(),
                        many: candidate.in_array,
                    });
                }
            }
        }
    }

    Ok(Diagram { collections: boxes, relations, partial })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::oid::ObjectId;

    #[test]
    fn fields_named_like_references() {
        for name in ["customerId", "customer_id", "author.userId", "productRef", "parent_ref", "ownerID", "productIds", "tag_ids", "userIDs", "itemRefs"] {
            assert!(named_like_reference(name), "{name}");
        }
        for name in ["_id", "id", "status", "paid", "android"] {
            assert!(!named_like_reference(name), "{name}");
        }
    }

    #[test]
    fn candidates_and_fields_are_gathered_from_documents() {
        let customer = ObjectId::new();
        let tag = ObjectId::new();
        let mut types = BTreeMap::new();
        let mut candidates = BTreeMap::new();
        gather(
            &doc! { "_id": ObjectId::new(), "customer": customer, "sku": "A1", "productId": "A1", "tags": [tag], "lines": [{ "itemId": 4 }], "total": 5 },
            "",
            0,
            &mut types,
            &mut candidates,
        );

        assert_eq!(candidates.keys().collect::<Vec<_>>(), ["customer", "lines.itemId", "productId", "tags"]);
        assert!(candidates["tags"].in_array);
        assert!(!candidates["customer"].in_array);
        assert_eq!(candidates["customer"].values, [Bson::ObjectId(customer)]);

        let (fields, more) = field_summaries(&types, &["_id".into(), "customer".into(), "total".into()]);
        assert_eq!(fields.iter().map(|field| (field.name.as_str(), field.kind.as_str())).collect::<Vec<_>>(), [("_id", "objectId"), ("customer", "objectId"), ("total", "int")]);
        assert_eq!(more, 0);
    }

    #[test]
    fn references_need_most_values_to_match() {
        assert!(holds(10, 20));
        assert!(holds(1, 1));
        assert!(!holds(3, 20));
        assert!(!holds(0, 0));
    }

    #[test]
    fn views_join_through_their_stages() {
        let pipeline = vec![
            Bson::Document(doc! { "$lookup": { "from": "customers", "as": "c", "pipeline": [{ "$lookup": { "from": "regions", "as": "r" } }] } }),
            Bson::Document(doc! { "$unionWith": "archive" }),
            Bson::Document(doc! { "$unionWith": { "coll": "old" } }),
            Bson::Document(doc! { "$match": {} }),
        ];
        assert_eq!(joined_by(&pipeline), ["customers", "regions", "archive", "old"]);
    }
}
