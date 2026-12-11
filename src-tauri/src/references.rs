use std::time::{Duration, Instant};

use mongodb::{
    bson::{doc, spec::ElementType, Bson, Document},
    Database,
};
use serde::Serialize;
use tauri::State;

use crate::{client_for, documents::parse_document, server_errors, AppState};

// Following references between documents of a database. MongoDB doesn't record them, so they are
// found by looking: the document a value points to is the one with that _id in some collection;
// the documents pointing to one hold its _id in some field, found by sampling each collection.

const MAX_COLLECTIONS: usize = 300;
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(2);
const COUNT_TIMEOUT: Duration = Duration::from_secs(3);
const SAMPLE_SIZE: i64 = 200;
const MAX_FIELDS_PER_COLLECTION: usize = 30;
const MAX_DEPTH: usize = 6;
// Looking for the documents that point to one stops after this long, and says it stopped.
const SEARCH_BUDGET: Duration = Duration::from_secs(20);

fn value_of(text: &str) -> Result<Bson, String> {
    parse_document("value", Some(&format!("{{\"v\": {text}}}")))?
        .and_then(|wrapped| wrapped.get("v").cloned())
        .ok_or_else(|| "No value to look for".to_string())
}

// The collections of a database that hold documents, without the server's own.
async fn collections(database: &Database) -> Result<Vec<String>, String> {
    let mut names = database
        .list_collection_names()
        .filter(doc! { "type": "collection" })
        .await
        .map_err(|error| server_errors::describe("list the collections", &error))?;

    names.retain(|name| !name.starts_with("system."));
    names.sort();
    names.truncate(MAX_COLLECTIONS);
    Ok(names)
}

// "customerId", "customer_id", "customer" all suggest a collection named customer or customers.
fn suggested_by(field: &str) -> String {
    let last = field.rsplit('.').next().unwrap_or(field).to_lowercase();
    let trimmed = last.trim_end_matches("_id").trim_end_matches("id").trim_end_matches("ref").trim_end_matches('_');
    if trimmed.is_empty() {
        last
    } else {
        trimmed.to_string()
    }
}

// The collections the field's name suggests come first, so that the usual case is found at once.
fn in_likely_order(mut names: Vec<String>, field: &str) -> Vec<String> {
    let suggested = suggested_by(field);
    names.sort_by_key(|name| !name.to_lowercase().starts_with(&suggested));
    names
}

// The collections holding a document whose _id is `value`.
#[tauri::command]
pub async fn find_referenced(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    value: String,
    field: String,
) -> Result<Vec<String>, String> {
    let value = value_of(&value)?;
    let database = client_for(&state, &connection_id)?.database(&database_name);
    let mut found = Vec::new();

    for name in in_likely_order(collections(&database).await?, &field) {
        let hit = database
            .collection::<Document>(&name)
            .find_one(doc! { "_id": value.clone() })
            .projection(doc! { "_id": 1 })
            .max_time(LOOKUP_TIMEOUT)
            .await;

        if let Ok(Some(_)) = hit {
            found.push(name);
        }
    }

    Ok(found)
}

// The paths in `document` holding values of the type `kind`, array elements included, as a filter would name them.
fn paths_of_type(document: &Document, kind: ElementType, prefix: &str, depth: usize, into: &mut Vec<String>) {
    for (key, value) in document {
        let path = if prefix.is_empty() { key.clone() } else { format!("{prefix}.{key}") };
        collect(value, kind, &path, depth, into);
    }
}

fn collect(value: &Bson, kind: ElementType, path: &str, depth: usize, into: &mut Vec<String>) {
    match value {
        Bson::Document(inner) if depth < MAX_DEPTH => paths_of_type(inner, kind, path, depth + 1, into),
        Bson::Array(items) => {
            for item in items.iter().take(20) {
                collect(item, kind, path, depth, into);
            }
        }
        other if other.element_type() == kind && !into.iter().any(|known| known == path) => into.push(path.to_string()),
        _ => {}
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Referrer {
    collection: String,
    field: String,
    count: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Referrers {
    referrers: Vec<Referrer>,
    // Collections looked at, and whether the search stopped before looking at all of them.
    collections: usize,
    stopped_early: bool,
}

// The fields of the database's collections that hold `id`, the _id of a document of `collection_name`,
// with how many documents hold it in each.
#[tauri::command]
pub async fn find_referrers(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    id: String,
) -> Result<Referrers, String> {
    let id = value_of(&id)?;
    let kind = id.element_type();
    let database = client_for(&state, &connection_id)?.database(&database_name);
    let started = Instant::now();

    let names = collections(&database).await?;
    let mut referrers = Vec::new();
    let mut looked = 0;

    for name in &names {
        if started.elapsed() > SEARCH_BUDGET {
            break;
        }
        looked += 1;

        let collection = database.collection::<Document>(name);

        // The fields that hold values of the id's type, learned from a sample.
        let mut fields = Vec::new();
        if let Ok(mut cursor) = collection.aggregate([doc! { "$sample": { "size": SAMPLE_SIZE } }]).await {
            while let Ok(true) = cursor.advance().await {
                if let Ok(document) = cursor.deserialize_current() {
                    paths_of_type(&document, kind, "", 0, &mut fields);
                }
            }
        }

        // A document's own _id is not a reference to it.
        fields.retain(|field| !(field == "_id" && name == &collection_name));
        fields.truncate(MAX_FIELDS_PER_COLLECTION);

        for field in fields {
            let mut filter = Document::new();
            filter.insert(&field, id.clone());

            if let Ok(count) = collection.count_documents(filter).max_time(COUNT_TIMEOUT).await {
                if count > 0 {
                    referrers.push(Referrer { collection: name.clone(), field, count });
                }
            }
        }
    }

    Ok(Referrers { referrers, collections: looked, stopped_early: looked < names.len() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::oid::ObjectId;

    #[test]
    fn field_names_suggest_collections() {
        assert_eq!(suggested_by("customerId"), "customer");
        assert_eq!(suggested_by("order.customer_id"), "customer");
        assert_eq!(suggested_by("productRef"), "product");
        assert_eq!(suggested_by("_id"), "_id");
        assert_eq!(
            in_likely_order(vec!["audit".into(), "customers".into(), "orders".into()], "customerId"),
            ["customers", "audit", "orders"]
        );
    }

    #[test]
    fn paths_of_a_type_are_found_in_nested_documents_and_arrays() {
        let id = ObjectId::new();
        let document = doc! {
            "_id": id,
            "customerId": id,
            "name": "Ada",
            "lines": [{ "productId": id, "qty": 1 }, { "productId": id }],
            "tags": [id],
            "meta": { "createdBy": id, "deeper": { "by": id } },
        };

        let mut paths = Vec::new();
        paths_of_type(&document, ElementType::ObjectId, "", 0, &mut paths);

        assert_eq!(paths, ["_id", "customerId", "lines.productId", "tags", "meta.createdBy", "meta.deeper.by"]);
    }

    #[test]
    fn values_arrive_as_extended_json() {
        assert_eq!(value_of(r#"{"$numberInt": "5"}"#).unwrap(), Bson::Int32(5));
        assert_eq!(value_of(r#""abc""#).unwrap(), Bson::String("abc".into()));
        assert!(value_of("not json").is_err());
    }
}
