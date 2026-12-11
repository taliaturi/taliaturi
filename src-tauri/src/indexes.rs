use std::collections::HashMap;

use mongodb::{
    bson::{doc, Bson, Document},
    Database,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{client_for, documents::parse_document, server_errors, AppState};

const KINDS: [&str; 5] = ["asc", "desc", "text", "2dsphere", "hashed"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IndexKey {
    field: String,
    // "asc", "desc", "text", "2dsphere", "hashed", or whatever else the server reports.
    kind: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    name: String,
    keys: Vec<IndexKey>,
    unique: bool,
    sparse: bool,
    hidden: bool,
    ttl_seconds: Option<i64>,
    // Extended JSON of the partial filter expression.
    partial_filter: Option<serde_json::Value>,
    // The next three are best effort: None when the server would not report them.
    size_bytes: Option<f64>,
    usage_count: Option<i64>,
    usage_since: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewIndex {
    keys: Vec<IndexKey>,
    name: Option<String>,
    #[serde(default)]
    unique: bool,
    #[serde(default)]
    sparse: bool,
    ttl_seconds: Option<i64>,
    // Extended JSON text of the partial filter expression.
    partial_filter: Option<String>,
}

pub(crate) fn as_number(value: &Bson) -> Option<f64> {
    match value {
        Bson::Int32(number) => Some(f64::from(*number)),
        Bson::Int64(number) => Some(*number as f64),
        Bson::Double(number) => Some(*number),
        _ => None,
    }
}

fn key_kind(value: &Bson) -> String {
    match (as_number(value), value) {
        (Some(direction), _) if direction < 0.0 => "desc".to_string(),
        (Some(_), _) => "asc".to_string(),
        (None, Bson::String(kind)) => kind.clone(),
        (None, other) => other.to_string(),
    }
}

// Reads one entry of a listIndexes reply.
fn index_from_document(index: &Document) -> Option<IndexInfo> {
    let mut keys = Vec::new();

    for (field, value) in index.get_document("key").ok()? {
        match field.as_str() {
            // A text index stores its fields under "weights", not in the key itself.
            "_fts" => {
                if let Ok(weights) = index.get_document("weights") {
                    keys.extend(weights.keys().map(|field| IndexKey { field: field.clone(), kind: "text".to_string() }));
                }
            }
            "_ftsx" => {}
            _ => keys.push(IndexKey { field: field.clone(), kind: key_kind(value) }),
        }
    }

    Some(IndexInfo {
        name: index.get_str("name").ok()?.to_string(),
        keys,
        unique: index.get_bool("unique").unwrap_or(false),
        sparse: index.get_bool("sparse").unwrap_or(false),
        hidden: index.get_bool("hidden").unwrap_or(false),
        ttl_seconds: index.get("expireAfterSeconds").and_then(as_number).map(|seconds| seconds as i64),
        partial_filter: index
            .get_document("partialFilterExpression")
            .ok()
            .map(|filter| Bson::Document(filter.clone()).into_canonical_extjson()),
        size_bytes: None,
        usage_count: None,
        usage_since: None,
    })
}

// The name MongoDB itself would give the index, e.g. "status_1_total_-1".
fn default_name(keys: &[IndexKey]) -> String {
    keys.iter()
        .map(|key| {
            let suffix = match key.kind.as_str() {
                "asc" => "1",
                "desc" => "-1",
                other => other,
            };
            format!("{}_{suffix}", key.field.trim())
        })
        .collect::<Vec<_>>()
        .join("_")
}

// Builds the entry for a createIndexes command, refusing combinations the server would reject
// with a less helpful message.
fn build_index_spec(index: &NewIndex) -> Result<Document, String> {
    if index.keys.is_empty() {
        return Err("An index needs at least one field".to_string());
    }

    let mut key = Document::new();

    for IndexKey { field, kind } in &index.keys {
        let field = field.trim();

        if field.is_empty() || field.starts_with('$') {
            return Err(format!("Invalid field name: \"{field}\""));
        }

        if key.contains_key(field) {
            return Err(format!("The field \"{field}\" is listed twice"));
        }

        let value = match kind.as_str() {
            "asc" => Bson::Int32(1),
            "desc" => Bson::Int32(-1),
            other if KINDS.contains(&other) => Bson::String(other.to_string()),
            other => return Err(format!("Unknown index type: {other}")),
        };

        key.insert(field, value);
    }

    let has_kind = |kind: &str| index.keys.iter().any(|key| key.kind == kind);

    if index.unique && has_kind("hashed") {
        return Err("A hashed index cannot be unique".to_string());
    }

    let name = match index.name.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => name.to_string(),
        _ => default_name(&index.keys),
    };

    let mut spec = doc! { "key": key, "name": name };

    if index.unique {
        spec.insert("unique", true);
    }

    if index.sparse {
        spec.insert("sparse", true);
    }

    if let Some(seconds) = index.ttl_seconds {
        if index.keys.len() != 1 || !(has_kind("asc") || has_kind("desc")) {
            return Err("Automatic expiry (TTL) needs an index on a single ascending or descending field".to_string());
        }

        if seconds < 0 {
            return Err("The expiry time cannot be negative".to_string());
        }

        spec.insert("expireAfterSeconds", seconds);
    }

    if let Some(filter) = parse_document("partial filter", index.partial_filter.as_deref())? {
        spec.insert("partialFilterExpression", filter);
    }

    Ok(spec)
}

fn database_for(state: &State<AppState>, connection_id: &str, database_name: &str) -> Result<Database, String> {
    Ok(client_for(state, connection_id)?.database(database_name))
}

// Size of each index by name; empty when the server won't say.
async fn index_sizes(database: &Database, collection_name: &str) -> HashMap<String, f64> {
    let Ok(stats) = database.run_command(doc! { "collStats": collection_name }).await else {
        return HashMap::new();
    };

    stats
        .get_document("indexSizes")
        .map(|sizes| {
            sizes
                .iter()
                .filter_map(|(name, size)| Some((name.clone(), as_number(size)?)))
                .collect()
        })
        .unwrap_or_default()
}

// How often each index was used, and since when; empty when the server won't say.
async fn index_usage(database: &Database, collection_name: &str) -> HashMap<String, (i64, Option<String>)> {
    let mut usage = HashMap::new();

    let Ok(mut cursor) = database
        .collection::<Document>(collection_name)
        .aggregate([doc! { "$indexStats": {} }])
        .await
    else {
        return usage;
    };

    while let Ok(true) = cursor.advance().await {
        let Ok(stats) = cursor.deserialize_current() else {
            continue;
        };

        if let (Ok(name), Ok(accesses)) = (stats.get_str("name"), stats.get_document("accesses")) {
            let count = accesses.get("ops").and_then(as_number).unwrap_or(0.0) as i64;
            let since = accesses
                .get_datetime("since")
                .ok()
                .and_then(|since| since.try_to_rfc3339_string().ok());

            usage.insert(name.to_string(), (count, since));
        }
    }

    usage
}

#[tauri::command]
pub async fn list_indexes(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
) -> Result<Vec<IndexInfo>, String> {
    let database = database_for(&state, &connection_id, &database_name)?;

    let reply = database
        .run_command(doc! { "listIndexes": &collection_name })
        .await
        .map_err(|error| server_errors::describe("list indexes", &error))?;

    let batch = reply
        .get_document("cursor")
        .and_then(|cursor| cursor.get_array("firstBatch"))
        .map_err(|error| format!("Failed to read indexes: {error}"))?;

    let mut indexes: Vec<IndexInfo> = batch
        .iter()
        .filter_map(|index| index_from_document(index.as_document()?))
        .collect();

    let sizes = index_sizes(&database, &collection_name).await;
    let usage = index_usage(&database, &collection_name).await;

    for index in &mut indexes {
        index.size_bytes = sizes.get(&index.name).copied();

        if let Some((count, since)) = usage.get(&index.name) {
            index.usage_count = Some(*count);
            index.usage_since = since.clone();
        }
    }

    Ok(indexes)
}

// Returns the name of the index that was created.
#[tauri::command]
pub async fn create_index(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    index: NewIndex,
) -> Result<String, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let spec = build_index_spec(&index)?;
    let name = spec.get_str("name").unwrap_or_default().to_string();
    let keys = spec.get_document("key").cloned().unwrap_or_default();
    let database = database_for(&state, &connection_id, &database_name)?;

    if let Err(error) = database.run_command(doc! { "createIndexes": &collection_name, "indexes": [spec] }).await {
        // A unique index can't be built over values that are already repeated: say which.
        let collection = database.collection::<Document>(&collection_name);
        let duplicate = crate::server_errors::repeated_values(&collection, &error, &keys, &name).await;

        let fields = keys.keys().cloned().collect::<Vec<_>>().join(" and ");

        let message = match &duplicate {
            // Documents without the field count as holding null, so only one of them may lack it.
            Some(duplicate) if crate::server_errors::all_null(&duplicate.values) => format!(
                "Failed to create the index: {} documents have no {fields} (or have it null), and a unique index counts a missing field as null, so it allows only one document without it. Make the index sparse, or partial, to leave those documents out.",
                duplicate.count.unwrap_or(2),
            ),
            Some(duplicate) => format!(
                "Failed to create the index: {} documents already share the same {fields}, and a unique index allows each value only once. Remove or change the repeated values first.",
                duplicate.count.unwrap_or(2),
            ),
            None => crate::server_errors::describe("create the index", &error),
        };

        return Err(crate::server_errors::with_duplicate(message, duplicate));
    }

    Ok(name)
}

#[tauri::command]
pub async fn drop_index(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    index_name: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    if index_name == "_id_" {
        return Err("The index on _id cannot be removed".to_string());
    }

    database_for(&state, &connection_id, &database_name)?
        .run_command(doc! { "dropIndexes": &collection_name, "index": &index_name })
        .await
        .map_err(|error| server_errors::describe("drop index", &error))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(field: &str, kind: &str) -> IndexKey {
        IndexKey { field: field.to_string(), kind: kind.to_string() }
    }

    fn new_index(keys: Vec<IndexKey>) -> NewIndex {
        NewIndex { keys, name: None, unique: false, sparse: false, ttl_seconds: None, partial_filter: None }
    }

    #[test]
    fn reads_a_compound_index_with_its_options() {
        let index = index_from_document(&doc! {
            "v": 2,
            "key": { "status": 1, "total": -1.0, "location": "2dsphere" },
            "name": "status_1_total_-1_location_2dsphere",
            "unique": true,
            "sparse": true,
            "partialFilterExpression": { "total": { "$gt": 5_i64 } },
        })
        .unwrap();

        assert_eq!(index.name, "status_1_total_-1_location_2dsphere");
        assert_eq!(index.keys, vec![key("status", "asc"), key("total", "desc"), key("location", "2dsphere")]);
        assert!(index.unique && index.sparse && !index.hidden);
        assert_eq!(index.ttl_seconds, None);
        assert_eq!(
            index.partial_filter,
            Some(serde_json::json!({ "total": { "$gt": { "$numberLong": "5" } } }))
        );
    }

    #[test]
    fn reads_ttl_and_hidden_indexes() {
        let index = index_from_document(&doc! {
            "key": { "createdAt": 1 },
            "name": "createdAt_1",
            "expireAfterSeconds": 3600.0,
            "hidden": true,
        })
        .unwrap();

        assert_eq!(index.ttl_seconds, Some(3600));
        assert!(index.hidden && !index.unique);
    }

    #[test]
    fn reads_the_fields_of_a_text_index_from_its_weights() {
        let index = index_from_document(&doc! {
            "key": { "category": 1, "_fts": "text", "_ftsx": 1 },
            "name": "search",
            "weights": { "description": 1, "title": 10 },
        })
        .unwrap();

        assert_eq!(index.keys, vec![key("category", "asc"), key("description", "text"), key("title", "text")]);
    }

    #[test]
    fn skips_entries_without_a_name_or_key() {
        assert!(index_from_document(&doc! { "key": { "a": 1 } }).is_none());
        assert!(index_from_document(&doc! { "name": "a_1" }).is_none());
    }

    #[test]
    fn builds_a_spec_with_the_default_name() {
        let spec = build_index_spec(&new_index(vec![key("status", "asc"), key(" total ", "desc")])).unwrap();

        assert_eq!(spec, doc! { "key": { "status": 1, "total": -1 }, "name": "status_1_total_-1" });
        assert_eq!(default_name(&[key("body", "text"), key("loc", "2dsphere")]), "body_text_loc_2dsphere");
    }

    #[test]
    fn builds_a_spec_with_every_option() {
        let index = NewIndex {
            keys: vec![key("createdAt", "asc")],
            name: Some("  expiry  ".to_string()),
            unique: true,
            sparse: true,
            ttl_seconds: Some(86400),
            partial_filter: Some(r#"{ "status": "draft" }"#.to_string()),
        };

        assert_eq!(
            build_index_spec(&index).unwrap(),
            doc! {
                "key": { "createdAt": 1 },
                "name": "expiry",
                "unique": true,
                "sparse": true,
                "expireAfterSeconds": 86400_i64,
                "partialFilterExpression": { "status": "draft" },
            }
        );
    }

    #[test]
    fn refuses_invalid_definitions() {
        let invalid = [
            new_index(vec![]),
            new_index(vec![key("", "asc")]),
            new_index(vec![key("$where", "asc")]),
            new_index(vec![key("a", "asc"), key("a", "desc")]),
            new_index(vec![key("a", "sideways")]),
            NewIndex { unique: true, ..new_index(vec![key("a", "hashed")]) },
            NewIndex { ttl_seconds: Some(60), ..new_index(vec![key("a", "asc"), key("b", "asc")]) },
            NewIndex { ttl_seconds: Some(60), ..new_index(vec![key("a", "text")]) },
            NewIndex { ttl_seconds: Some(-1), ..new_index(vec![key("a", "asc")]) },
            NewIndex { partial_filter: Some("{ nope }".to_string()), ..new_index(vec![key("a", "asc")]) },
        ];

        for index in &invalid {
            assert!(build_index_spec(index).is_err(), "{index:?} should be refused");
        }
    }

    #[test]
    fn a_blank_partial_filter_is_ignored() {
        let index = NewIndex { partial_filter: Some("   ".to_string()), ..new_index(vec![key("a", "asc")]) };
        assert_eq!(build_index_spec(&index).unwrap(), doc! { "key": { "a": 1 }, "name": "a_1" });
    }
}
