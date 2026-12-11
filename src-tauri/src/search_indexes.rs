use mongodb::{
    bson::{Bson, Document},
    error::Error,
    SearchIndexModel, SearchIndexType,
};
use serde::Serialize;
use tauri::State;

use crate::{client_for, documents::parse_document, server_errors, AppState};

// Atlas Search and Vector Search indexes of a collection. They live in Atlas, or in a local Atlas
// deployment; a plain server answers that it has no search, which is shown rather than failed.

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndex {
    name: String,
    // "search" or "vectorSearch"
    kind: String,
    // "READY", "BUILDING", "PENDING", "FAILED", "DELETING", "STALE"…
    status: Option<String>,
    queryable: bool,
    // The definition in canonical Extended JSON: the latest one asked for, when it differs.
    definition: serde_json::Value,
    message: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexes {
    // False when the server has no search; `reason` then says why.
    available: bool,
    reason: Option<String>,
    indexes: Vec<SearchIndex>,
}

pub fn search_index_from(entry: &Document) -> Option<SearchIndex> {
    let definition = entry
        .get_document("latestDefinition")
        .or_else(|_| entry.get_document("definition"))
        .map(|definition| Bson::Document(definition.clone()).into_canonical_extjson())
        .unwrap_or(serde_json::Value::Null);

    Some(SearchIndex {
        name: entry.get_str("name").ok()?.to_string(),
        kind: entry.get_str("type").unwrap_or("search").to_string(),
        status: entry.get_str("status").ok().map(str::to_string),
        queryable: entry.get_bool("queryable").unwrap_or(false),
        definition,
        message: entry.get_str("message").ok().map(str::to_string),
    })
}

// Whether an error means the server has no search at all, rather than that something failed.
pub fn without_search(message: &str) -> bool {
    let message = message.to_lowercase();
    [
        "requires additional configuration",
        "search index commands are only supported",
        // MongoDB 6.0 and 7.0
        "is only allowed on mongodb atlas",
        "mongot",
        "unrecognized pipeline stage name: '$listsearchindexes'",
        "no such command: 'createsearchindexes'",
    ]
    .iter()
    .any(|sign| message.contains(sign))
}

const NO_SEARCH: &str = "This server has no Atlas Search: search indexes need a cluster on MongoDB Atlas, or a local Atlas deployment.";

fn no_search(error: &Error) -> Option<String> {
    without_search(&error.to_string()).then(|| NO_SEARCH.to_string())
}

#[tauri::command]
pub async fn list_search_indexes(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
) -> Result<SearchIndexes, String> {
    let collection = client_for(&state, &connection_id)?.database(&database_name).collection::<Document>(&collection_name);
    let unavailable = |reason: String| Ok(SearchIndexes { available: false, reason: Some(reason), indexes: Vec::new() });

    let mut cursor = match collection.list_search_indexes().await {
        Ok(cursor) => cursor,
        Err(error) => return no_search(&error).map_or_else(|| Err(server_errors::describe("list the search indexes", &error)), unavailable),
    };

    let mut indexes = Vec::new();
    loop {
        match cursor.advance().await {
            Ok(true) => {
                let entry: Document = cursor.deserialize_current().map_err(|error| error.to_string())?;
                indexes.extend(search_index_from(&entry));
            }
            Ok(false) => break,
            Err(error) => {
                return no_search(&error).map_or_else(|| Err(server_errors::describe("list the search indexes", &error)), unavailable)
            }
        }
    }
    indexes.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(SearchIndexes { available: true, reason: None, indexes })
}

fn definition_of(text: &str) -> Result<Document, String> {
    parse_document("definition", Some(text))?.ok_or_else(|| "Write the index's definition".to_string())
}

fn search_error(action: &str, error: &Error) -> String {
    no_search(error).unwrap_or_else(|| server_errors::describe(action, error))
}

// Creates a search index; Atlas builds it in the background, and its status says when it is ready.
#[tauri::command]
pub async fn create_search_index(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    name: String,
    kind: String,
    definition: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;
    let name = name.trim();
    if name.is_empty() {
        return Err("Enter a name for the index".to_string());
    }
    let index_type = match kind.as_str() {
        "search" => SearchIndexType::Search,
        "vectorSearch" => SearchIndexType::VectorSearch,
        other => return Err(format!("{other} is not a kind of search index")),
    };
    let model = SearchIndexModel::builder().name(name.to_string()).index_type(index_type).definition(definition_of(&definition)?).build();

    client_for(&state, &connection_id)?
        .database(&database_name)
        .collection::<Document>(&collection_name)
        .create_search_index(model)
        .await
        .map_err(|error| search_error("create the search index", &error))?;
    Ok(())
}

#[tauri::command]
pub async fn update_search_index(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    name: String,
    definition: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;
    client_for(&state, &connection_id)?
        .database(&database_name)
        .collection::<Document>(&collection_name)
        .update_search_index(name, definition_of(&definition)?)
        .await
        .map_err(|error| search_error("change the search index", &error))
}

#[tauri::command]
pub async fn drop_search_index(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    name: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;
    client_for(&state, &connection_id)?
        .database(&database_name)
        .collection::<Document>(&collection_name)
        .drop_search_index(name)
        .await
        .map_err(|error| search_error("drop the search index", &error))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::doc;

    #[test]
    fn search_indexes_are_read_from_their_listing() {
        let index = search_index_from(&doc! {
            "id": "abc", "name": "default", "type": "search", "status": "READY", "queryable": true,
            "latestDefinition": { "mappings": { "dynamic": true } },
        })
        .unwrap();
        assert_eq!(
            index,
            SearchIndex {
                name: "default".into(),
                kind: "search".into(),
                status: Some("READY".into()),
                queryable: true,
                definition: serde_json::json!({ "mappings": { "dynamic": true } }),
                message: None,
            }
        );

        let vector = search_index_from(&doc! { "name": "vectors", "type": "vectorSearch", "status": "BUILDING", "definition": { "fields": [] } }).unwrap();
        assert_eq!((vector.kind.as_str(), vector.queryable), ("vectorSearch", false));
        assert!(search_index_from(&doc! { "type": "search" }).is_none());
    }

    #[test]
    fn a_server_without_search_is_told_apart_from_a_failure() {
        assert!(without_search("Using Atlas Search Database Commands and the $listSearchIndexes aggregation stage requires additional configuration."));
        assert!(without_search("Search index commands are only supported with Atlas."));
        assert!(without_search("$listSearchIndexes stage is only allowed on MongoDB Atlas"));
        assert!(!without_search("not authorized on shop to execute command"));
    }
}
