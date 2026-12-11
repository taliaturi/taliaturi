use std::time::Duration;

use mongodb::bson::{doc, Bson, Document};
use serde::Serialize;
use tauri::State;

use crate::{client_for, documents::parse_document, indexes::as_number, AppState};

// Counting over a whole large collection can take a while; past this, only a part of it is counted.
const FULL_SCAN_TIMEOUT: Duration = Duration::from_secs(3);
pub(crate) const PARTIAL_SCAN_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const PARTIAL_SCAN_DOCUMENTS: i64 = 10_000;
const MAX_VALUES: i64 = 100;
const DISTRIBUTION_VALUES: i64 = 50;
// A distribution counts more than suggestions do, so it may take longer before falling back to a part.
const DISTRIBUTION_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldValue {
    // Canonical Extended JSON, so that a value keeps its exact type.
    value: serde_json::Value,
    // Documents holding it.
    count: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldValues {
    // Most frequent first.
    values: Vec<FieldValue>,
    // Set when the whole collection took too long and only this many matching documents were counted.
    scanned: Option<i64>,
}

pub(crate) fn validate_path(field: &str) -> Result<(), String> {
    if field.is_empty() || field.starts_with('$') || field.split('.').any(str::is_empty) {
        return Err(format!("\"{field}\" is not a field that values can be listed for"));
    }

    Ok(())
}

// Prepares the documents to count: those matching `filter`, or only the first of them when scanning a part.
pub(crate) fn matching(filter: Option<Document>, scan: Option<i64>) -> Vec<Document> {
    let mut pipeline = Vec::new();

    if let Some(filter) = filter.filter(|filter| !filter.is_empty()) {
        pipeline.push(doc! { "$match": filter });
    }

    if let Some(documents) = scan {
        pipeline.push(doc! { "$limit": documents });
    }

    pipeline
}

// Counts each value once per document, reading the field from `path`: an array becomes its distinct
// elements, and documents without the field, or with null or an empty array, hold no value.
fn value_counts(path: &str, limit: i64) -> [Document; 5] {
    [
        doc! { "$project": { "_id": 0, "value": { "$cond": [{ "$isArray": path }, { "$setUnion": [path, []] }, path] } } },
        doc! { "$unwind": "$value" },
        doc! { "$group": { "_id": "$value", "count": { "$sum": 1 } } },
        doc! { "$sort": { "count": -1, "_id": 1 } },
        doc! { "$limit": limit },
    ]
}

// The values of a field among the documents matching `filter`, each with how many documents hold it.
// The elements of an array count as values of their own, once per document.
fn build_pipeline(filter: Option<Document>, field: &str, scan: Option<i64>, limit: i64) -> Result<Vec<Document>, String> {
    validate_path(field)?;

    let mut pipeline = matching(filter, scan);
    pipeline.extend(value_counts(&format!("${field}"), limit.clamp(1, MAX_VALUES)));

    Ok(pipeline)
}

// How a field is spread over the documents matching `filter`: its types, where it is missing,
// its most frequent values and how many different values it has.
fn build_distribution_pipeline(filter: Option<Document>, field: &str, scan: Option<i64>) -> Result<Vec<Document>, String> {
    validate_path(field)?;

    let mut pipeline = matching(filter, scan);
    let mut distinct = value_counts("$field", 1)[..3].to_vec();
    distinct.push(doc! { "$count": "count" });

    pipeline.extend([
        doc! { "$project": { "_id": 0, "field": format!("${field}") } },
        doc! { "$facet": {
            // $type names "missing" the documents without the field.
            "types": [
                { "$group": { "_id": { "$type": "$field" }, "count": { "$sum": 1 }, "min": { "$min": "$field" }, "max": { "$max": "$field" } } },
                { "$sort": { "count": -1, "_id": 1 } },
            ],
            "values": value_counts("$field", DISTRIBUTION_VALUES).to_vec(),
            "distinct": distinct,
        } },
    ]);

    Ok(pipeline)
}

fn value_from_group(group: Document) -> Option<FieldValue> {
    let count = as_number(group.get("count")?)?;
    let value = group.get("_id")?.clone();

    Some(FieldValue { value: value.into_canonical_extjson(), count: count as u64 })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeCount {
    // As $type names it: "string", "int", "date", "null", "missing", ...
    type_name: String,
    // Documents where the field has this type.
    count: u64,
    // The smallest and largest value of this type, in canonical Extended JSON.
    min: serde_json::Value,
    max: serde_json::Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldDistribution {
    // Documents counted: those matching the filter, or the part of them that was scanned.
    total: u64,
    // Most frequent first, "missing" included.
    types: Vec<TypeCount>,
    // Most frequent first, counted once per document.
    values: Vec<FieldValue>,
    // How many different values there are in all.
    distinct: u64,
    scanned: Option<i64>,
}

fn count_of(document: &Document) -> u64 {
    document.get("count").and_then(as_number).unwrap_or(0.0) as u64
}

fn groups(facets: &Document, name: &str) -> Vec<Document> {
    facets
        .get_array(name)
        .map(|groups| groups.iter().filter_map(|group| group.as_document().cloned()).collect())
        .unwrap_or_default()
}

fn distribution_from_facets(facets: &Document, scanned: Option<i64>) -> FieldDistribution {
    let types: Vec<TypeCount> = groups(facets, "types")
        .into_iter()
        .map(|group| TypeCount {
            type_name: group.get_str("_id").unwrap_or("unknown").to_string(),
            count: count_of(&group),
            min: group.get("min").cloned().unwrap_or(Bson::Null).into_canonical_extjson(),
            max: group.get("max").cloned().unwrap_or(Bson::Null).into_canonical_extjson(),
        })
        .collect();

    FieldDistribution {
        total: types.iter().map(|entry| entry.count).sum(),
        types,
        values: groups(facets, "values").into_iter().filter_map(value_from_group).collect(),
        distinct: groups(facets, "distinct").first().map(count_of).unwrap_or(0),
        scanned,
    }
}

#[tauri::command]
pub async fn field_values(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    field: String,
    limit: i64,
) -> Result<FieldValues, String> {
    let filter = parse_document("filter", filter.as_deref())?;
    let collection = client_for(&state, &connection_id)?
        .database(&database_name)
        .collection::<Document>(&collection_name);

    let run = |scan: Option<i64>, timeout: Duration| {
        let collection = collection.clone();
        let pipeline = build_pipeline(filter.clone(), &field, scan, limit);

        async move {
            let mut cursor = collection.aggregate(pipeline?).max_time(timeout).await.map_err(|error| error.to_string())?;
            let mut values = Vec::new();

            while cursor.advance().await.map_err(|error| error.to_string())? {
                let group: Document = cursor.deserialize_current().map_err(|error| error.to_string())?;
                values.extend(value_from_group(group));
            }

            Ok::<_, String>(values)
        }
    };

    if let Ok(values) = run(None, FULL_SCAN_TIMEOUT).await {
        return Ok(FieldValues { values, scanned: None });
    }

    let values = run(Some(PARTIAL_SCAN_DOCUMENTS), PARTIAL_SCAN_TIMEOUT)
        .await
        .map_err(|error| format!("Failed to list the values of {field}: {error}"))?;

    Ok(FieldValues { values, scanned: Some(PARTIAL_SCAN_DOCUMENTS) })
}

#[tauri::command]
pub async fn field_distribution(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    field: String,
) -> Result<FieldDistribution, String> {
    let filter = parse_document("filter", filter.as_deref())?;
    let collection = client_for(&state, &connection_id)?
        .database(&database_name)
        .collection::<Document>(&collection_name);

    let run = |scan: Option<i64>, timeout: Duration| {
        let collection = collection.clone();
        let pipeline = build_distribution_pipeline(filter.clone(), &field, scan);

        async move {
            let mut cursor = collection.aggregate(pipeline?).max_time(timeout).await.map_err(|error| error.to_string())?;
            let facets = if cursor.advance().await.map_err(|error| error.to_string())? {
                cursor.deserialize_current().map_err(|error| error.to_string())?
            } else {
                Document::new()
            };

            Ok::<_, String>(distribution_from_facets(&facets, scan))
        }
    };

    if let Ok(distribution) = run(None, DISTRIBUTION_TIMEOUT).await {
        return Ok(distribution);
    }

    run(Some(PARTIAL_SCAN_DOCUMENTS), PARTIAL_SCAN_TIMEOUT)
        .await
        .map_err(|error| format!("Failed to count the values of {field}: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pipeline_filters_unwinds_and_counts() {
        let pipeline = build_pipeline(Some(doc! { "status": "new" }), "items.sku", None, 20).unwrap();

        assert_eq!(pipeline[0], doc! { "$match": { "status": "new" } });
        assert_eq!(
            pipeline[1],
            doc! { "$project": { "_id": 0, "value": { "$cond": [{ "$isArray": "$items.sku" }, { "$setUnion": ["$items.sku", []] }, "$items.sku"] } } }
        );
        assert_eq!(pipeline.last(), Some(&doc! { "$limit": 20_i64 }));
        assert_eq!(pipeline.len(), 6);
    }

    #[test]
    fn a_partial_scan_limits_the_documents_after_the_filter() {
        let pipeline = build_pipeline(None, "status", Some(10_000), 500).unwrap();

        assert_eq!(pipeline[0], doc! { "$limit": 10_000_i64 });
        assert_eq!(pipeline.last(), Some(&doc! { "$limit": MAX_VALUES }));
    }

    #[test]
    fn only_plain_field_paths_are_accepted() {
        for field in ["", "$where", "a..b", ".a", "a."] {
            assert!(build_pipeline(None, field, None, 10).is_err(), "{field:?} should be refused");
        }
    }

    #[test]
    fn a_distribution_counts_types_values_and_distinct_values_at_once() {
        let pipeline = build_distribution_pipeline(Some(doc! { "status": "new" }), "total", Some(10)).unwrap();

        assert_eq!(pipeline[0], doc! { "$match": { "status": "new" } });
        assert_eq!(pipeline[1], doc! { "$limit": 10_i64 });
        assert_eq!(pipeline[2], doc! { "$project": { "_id": 0, "field": "$total" } });

        let facets = pipeline[3].get_document("$facet").unwrap();
        assert_eq!(facets.get_array("values").unwrap().last(), Some(&Bson::Document(doc! { "$limit": DISTRIBUTION_VALUES })));
        assert_eq!(facets.get_array("distinct").unwrap().len(), 4);
        assert!(build_distribution_pipeline(None, "a..b", None).is_err());
    }

    #[test]
    fn facets_become_a_distribution() {
        let facets = doc! {
            "types": [
                { "_id": "string", "count": 3, "min": "a", "max": "c" },
                { "_id": "missing", "count": 2_i64, "min": Bson::Null, "max": Bson::Null },
            ],
            "values": [{ "_id": "a", "count": 2 }],
            "distinct": [{ "count": 3 }],
        };
        let distribution = distribution_from_facets(&facets, None);

        assert_eq!(distribution.total, 5);
        assert_eq!(distribution.types[1].type_name, "missing");
        assert_eq!(distribution.types[0].max, serde_json::json!("c"));
        assert_eq!(distribution.values.len(), 1);
        assert_eq!(distribution.distinct, 3);

        let empty = distribution_from_facets(&doc! { "types": [], "values": [], "distinct": [] }, Some(10));
        assert_eq!((empty.total, empty.distinct, empty.scanned), (0, 0, Some(10)));
    }

    #[test]
    fn groups_become_values_with_their_type() {
        let value = value_from_group(doc! { "_id": 5_i64, "count": 3_i32 }).unwrap();

        assert_eq!(value.value, serde_json::json!({ "$numberLong": "5" }));
        assert_eq!(value.count, 3);
        assert!(value_from_group(doc! { "count": 3_i32 }).is_none());
        assert!(value_from_group(doc! { "_id": Bson::Null }).is_none());
    }
}
