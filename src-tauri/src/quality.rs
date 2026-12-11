use std::time::Duration;

use mongodb::bson::{doc, Bson, Document};
use serde::Serialize;
use tauri::State;

use crate::{
    client_for,
    documents::parse_document,
    indexes::as_number,
    values::{matching, validate_path, PARTIAL_SCAN_DOCUMENTS, PARTIAL_SCAN_TIMEOUT},
    AppState,
};

// Past this, only the first documents of the filter are looked at.
const FULL_SCAN_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_FIELDS: usize = 200;
const MAX_DUPLICATE_GROUPS: i64 = 100;
const IDS_PER_GROUP: i64 = 5;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeCount {
    // As $type names it, "missing" included.
    type_name: String,
    count: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldQuality {
    field: String,
    // Most frequent first.
    types: Vec<TypeCount>,
    // Documents where the field is an empty string, an empty array or an empty object.
    empty: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QualityReport {
    // Documents looked at.
    total: u64,
    fields: Vec<FieldQuality>,
    // Set when only this many matching documents were looked at, because all of them took too long.
    scanned: Option<i64>,
}

fn validate_fields(fields: &[String]) -> Result<(), String> {
    if fields.is_empty() {
        return Err("Choose at least one field".to_string());
    }

    fields.iter().try_for_each(|field| validate_path(field))
}

// One pass over the documents: for each field, how many documents hold each type, and how many an empty value.
fn build_quality_pipeline(filter: Option<Document>, fields: &[String], scan: Option<i64>) -> Result<Vec<Document>, String> {
    validate_fields(fields)?;

    let checks: Vec<Bson> = fields
        .iter()
        .enumerate()
        .map(|(index, field)| {
            let path = format!("${field}");
            Bson::Document(doc! {
                "k": index as i32,
                "t": { "$type": &path },
                "e": { "$in": [&path, ["", [], {}]] },
            })
        })
        .collect();

    let mut pipeline = matching(filter, scan);
    pipeline.extend([
        doc! { "$project": { "_id": 0, "q": checks } },
        doc! { "$unwind": "$q" },
        doc! { "$group": {
            "_id": { "k": "$q.k", "t": "$q.t" },
            "count": { "$sum": 1 },
            "empty": { "$sum": { "$cond": ["$q.e", 1, 0] } },
        } },
        doc! { "$sort": { "_id.k": 1, "count": -1, "_id.t": 1 } },
    ]);

    Ok(pipeline)
}

fn count_of(document: &Document, key: &str) -> u64 {
    document.get(key).and_then(as_number).unwrap_or(0.0) as u64
}

fn report_from_groups(fields: &[String], groups: Vec<Document>, scanned: Option<i64>) -> QualityReport {
    let mut report: Vec<FieldQuality> =
        fields.iter().map(|field| FieldQuality { field: field.clone(), types: Vec::new(), empty: 0 }).collect();

    for group in groups {
        let Ok(key) = group.get_document("_id") else { continue };
        let Some(entry) = key.get("k").and_then(as_number).and_then(|index| report.get_mut(index as usize)) else {
            continue;
        };

        entry.empty += count_of(&group, "empty");
        entry.types.push(TypeCount {
            type_name: key.get_str("t").unwrap_or("unknown").to_string(),
            count: count_of(&group, "count"),
        });
    }

    let total = report.first().map(|field| field.types.iter().map(|entry| entry.count).sum()).unwrap_or(0);

    QualityReport { total, fields: report, scanned }
}

#[tauri::command]
pub async fn field_quality(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    fields: Vec<String>,
) -> Result<QualityReport, String> {
    let filter = parse_document("filter", filter.as_deref())?;
    let fields: Vec<String> = fields.into_iter().take(MAX_FIELDS).collect();
    let collection = client_for(&state, &connection_id)?
        .database(&database_name)
        .collection::<Document>(&collection_name);

    let run = |scan: Option<i64>, timeout: Duration| {
        let collection = collection.clone();
        let pipeline = build_quality_pipeline(filter.clone(), &fields, scan);

        async move {
            let mut cursor = collection
                .aggregate(pipeline?)
                .allow_disk_use(true)
                .max_time(timeout)
                .await
                .map_err(|error| error.to_string())?;
            let mut groups = Vec::new();

            while cursor.advance().await.map_err(|error| error.to_string())? {
                groups.push(cursor.deserialize_current().map_err(|error| error.to_string())?);
            }

            Ok::<_, String>(groups)
        }
    };

    if let Ok(groups) = run(None, FULL_SCAN_TIMEOUT).await {
        return Ok(report_from_groups(&fields, groups, None));
    }

    let groups = run(Some(PARTIAL_SCAN_DOCUMENTS), PARTIAL_SCAN_TIMEOUT)
        .await
        .map_err(|error| format!("Failed to check the fields: {error}"))?;

    Ok(report_from_groups(&fields, groups, Some(PARTIAL_SCAN_DOCUMENTS)))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    // The shared values, by field, in canonical Extended JSON; null stands for missing too.
    values: serde_json::Value,
    // Documents sharing them.
    count: u64,
    // The _id of the first few of those documents.
    ids: Vec<serde_json::Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Duplicates {
    // Most documents first.
    groups: Vec<DuplicateGroup>,
    // Sets of values shared by more than one document, all of them, and the documents involved.
    group_count: u64,
    document_count: u64,
    scanned: Option<i64>,
}

// Group keys can't hold dots, so each field becomes a position.
fn key_name(index: usize) -> String {
    format!("k{index}")
}

// Values shared by several documents, compared the way a unique index compares them: a missing field
// counts as null, and each element of an array is a value of its own. `sparse` leaves out the documents
// without any of the fields, as a sparse index does; a partial index's filter goes in `filter`.
fn build_duplicates_pipeline(
    filter: Option<Document>,
    fields: &[String],
    sparse: bool,
    scan: Option<i64>,
    limit: i64,
) -> Result<Vec<Document>, String> {
    validate_fields(fields)?;

    let mut pipeline = matching(filter, scan);

    if sparse {
        let any: Vec<Document> = fields.iter().map(|field| doc! { field: { "$exists": true } }).collect();
        pipeline.push(doc! { "$match": { "$or": any } });
    }

    let mut projection = doc! { "_id": 1 };
    let mut key = Document::new();

    for (index, field) in fields.iter().enumerate() {
        projection.insert(key_name(index), format!("${field}"));
        key.insert(key_name(index), doc! { "$ifNull": [format!("${}", key_name(index)), Bson::Null] });
    }

    pipeline.push(doc! { "$project": projection });

    for index in 0..fields.len() {
        pipeline.push(doc! { "$unwind": { "path": format!("${}", key_name(index)), "preserveNullAndEmptyArrays": true } });
    }

    pipeline.extend([
        // Once per document, even when an array repeats a value.
        doc! { "$group": { "_id": { "v": key, "d": "$_id" } } },
        doc! { "$group": { "_id": "$_id.v", "count": { "$sum": 1 }, "ids": { "$push": "$_id.d" } } },
        doc! { "$match": { "count": { "$gt": 1 } } },
        doc! { "$facet": {
            "groups": [
                { "$sort": { "count": -1 } },
                { "$limit": limit.clamp(1, MAX_DUPLICATE_GROUPS) },
                { "$project": { "count": 1, "ids": { "$slice": ["$ids", IDS_PER_GROUP] } } },
            ],
            "summary": [{ "$group": { "_id": Bson::Null, "groups": { "$sum": 1 }, "documents": { "$sum": "$count" } } }],
        } },
    ]);

    Ok(pipeline)
}

fn duplicates_from_facets(fields: &[String], facets: &Document, scanned: Option<i64>) -> Duplicates {
    let documents = |name: &str| -> Vec<Document> {
        facets
            .get_array(name)
            .map(|items| items.iter().filter_map(|item| item.as_document().cloned()).collect())
            .unwrap_or_default()
    };

    let groups = documents("groups")
        .into_iter()
        .map(|group| {
            let shared = group.get_document("_id").cloned().unwrap_or_default();
            let mut values = Document::new();

            for (index, field) in fields.iter().enumerate() {
                values.insert(field, shared.get(key_name(index)).cloned().unwrap_or(Bson::Null));
            }

            DuplicateGroup {
                values: Bson::Document(values).into_canonical_extjson(),
                count: count_of(&group, "count"),
                ids: group
                    .get_array("ids")
                    .map(|ids| ids.iter().cloned().map(Bson::into_canonical_extjson).collect())
                    .unwrap_or_default(),
            }
        })
        .collect();

    let summary = documents("summary").into_iter().next().unwrap_or_default();

    Duplicates {
        groups,
        group_count: count_of(&summary, "groups"),
        document_count: count_of(&summary, "documents"),
        scanned,
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn find_duplicates(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    fields: Vec<String>,
    sparse: bool,
    limit: i64,
) -> Result<Duplicates, String> {
    let filter = parse_document("filter", filter.as_deref())?;
    let collection = client_for(&state, &connection_id)?
        .database(&database_name)
        .collection::<Document>(&collection_name);

    let run = |scan: Option<i64>, timeout: Duration| {
        let collection = collection.clone();
        let pipeline = build_duplicates_pipeline(filter.clone(), &fields, sparse, scan, limit);

        async move {
            let mut cursor = collection
                .aggregate(pipeline?)
                .allow_disk_use(true)
                .max_time(timeout)
                .await
                .map_err(|error| error.to_string())?;
            let facets = if cursor.advance().await.map_err(|error| error.to_string())? {
                cursor.deserialize_current().map_err(|error| error.to_string())?
            } else {
                Document::new()
            };

            Ok::<_, String>(facets)
        }
    };

    if let Ok(facets) = run(None, FULL_SCAN_TIMEOUT).await {
        return Ok(duplicates_from_facets(&fields, &facets, None));
    }

    let facets = run(Some(PARTIAL_SCAN_DOCUMENTS), PARTIAL_SCAN_TIMEOUT)
        .await
        .map_err(|error| format!("Failed to look for repeated values: {error}"))?;

    Ok(duplicates_from_facets(&fields, &facets, Some(PARTIAL_SCAN_DOCUMENTS)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_quality_pipeline_checks_every_field_in_one_pass() {
        let fields = ["name".to_string(), "address.city".to_string()];
        let pipeline = build_quality_pipeline(Some(doc! { "a": 1 }), &fields, None).unwrap();

        assert_eq!(pipeline[0], doc! { "$match": { "a": 1 } });
        let checks = pipeline[1].get_document("$project").unwrap().get_array("q").unwrap();
        assert_eq!(checks.len(), 2);
        assert_eq!(checks[1].as_document().unwrap().get_document("t").unwrap(), &doc! { "$type": "$address.city" });
        assert!(build_quality_pipeline(None, &[], None).is_err());
        assert!(build_quality_pipeline(None, &["$where".to_string()], None).is_err());
    }

    #[test]
    fn groups_become_a_report_per_field() {
        let fields = ["name".to_string(), "age".to_string()];
        let groups = vec![
            doc! { "_id": { "k": 0, "t": "string" }, "count": 3, "empty": 1 },
            doc! { "_id": { "k": 0, "t": "missing" }, "count": 1, "empty": 0 },
            doc! { "_id": { "k": 1, "t": "int" }, "count": 4_i64, "empty": 0 },
        ];
        let report = report_from_groups(&fields, groups, None);

        assert_eq!(report.total, 4);
        assert_eq!(report.fields[0].empty, 1);
        assert_eq!(report.fields[0].types[1].type_name, "missing");
        assert_eq!(report.fields[1].types[0].count, 4);
    }

    #[test]
    fn duplicates_follow_the_rules_of_a_unique_index() {
        let fields = ["email".to_string(), "tags".to_string()];
        let pipeline = build_duplicates_pipeline(Some(doc! { "active": true }), &fields, true, None, 1_000).unwrap();

        assert_eq!(pipeline[0], doc! { "$match": { "active": true } });
        assert_eq!(pipeline[1], doc! { "$match": { "$or": [{ "email": { "$exists": true } }, { "tags": { "$exists": true } }] } });
        assert_eq!(pipeline[2], doc! { "$project": { "_id": 1, "k0": "$email", "k1": "$tags" } });
        assert_eq!(pipeline[4], doc! { "$unwind": { "path": "$k1", "preserveNullAndEmptyArrays": true } });

        let groups = pipeline.last().unwrap().get_document("$facet").unwrap().get_array("groups").unwrap();
        assert_eq!(groups[1].as_document().unwrap(), &doc! { "$limit": MAX_DUPLICATE_GROUPS });
    }

    #[test]
    fn facets_become_duplicates_named_by_field() {
        let fields = ["address.city".to_string()];
        let facets = doc! {
            "groups": [{ "_id": { "k0": "Rome" }, "count": 2, "ids": [1, 2] }, { "_id": { "k0": Bson::Null }, "count": 2, "ids": [3, 4] }],
            "summary": [{ "_id": Bson::Null, "groups": 2, "documents": 4 }],
        };
        let duplicates = duplicates_from_facets(&fields, &facets, None);

        assert_eq!(duplicates.groups[0].values, serde_json::json!({ "address.city": "Rome" }));
        assert_eq!(duplicates.groups[1].values, serde_json::json!({ "address.city": null }));
        assert_eq!((duplicates.group_count, duplicates.document_count), (2, 4));

        let none = duplicates_from_facets(&fields, &doc! { "groups": [], "summary": [] }, Some(10));
        assert_eq!((none.groups.len(), none.group_count, none.scanned), (0, 0, Some(10)));
    }
}
