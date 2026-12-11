use futures_util::StreamExt;
use mongodb::{
    bson::{doc, Bson, Document},
    options::FullDocumentType,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime, State};

use crate::{client_for, server_errors, AppState};

// A collection's changes as they happen, from a change stream: each one sent to the frontend as an
// event, until the watch is stopped. Change streams need a replica set or a sharded cluster.

pub const CHANGE_EVENT: &str = "collection-change";
pub const STOPPED_EVENT: &str = "collection-watch-stopped";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    watch_id: String,
    // "insert", "update", "replace", "delete", "drop", "rename", "invalidate"…
    operation: String,
    // Milliseconds since the epoch, when the server has it.
    at: Option<i64>,
    // Canonical Extended JSON.
    document_key: Option<serde_json::Value>,
    full_document: Option<serde_json::Value>,
    updated_fields: Option<serde_json::Value>,
    removed_fields: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stopped {
    watch_id: String,
    // Why it stopped, when it wasn't asked to.
    error: Option<String>,
}

fn json(value: &Bson) -> serde_json::Value {
    value.clone().into_canonical_extjson()
}

pub fn change_from(watch_id: &str, event: &Document) -> Change {
    let description = event.get_document("updateDescription").ok();
    Change {
        watch_id: watch_id.to_string(),
        operation: event.get_str("operationType").unwrap_or("unknown").to_string(),
        at: event
            .get_datetime("wallTime")
            .ok()
            .map(|time| time.timestamp_millis())
            .or_else(|| event.get_timestamp("clusterTime").ok().map(|time| i64::from(time.time) * 1000)),
        document_key: event.get("documentKey").map(json),
        full_document: event.get("fullDocument").filter(|document| !matches!(document, Bson::Null)).map(json),
        updated_fields: description
            .and_then(|description| description.get("updatedFields"))
            .filter(|fields| fields.as_document().is_some_and(|fields| !fields.is_empty()))
            .map(json),
        removed_fields: description
            .and_then(|description| description.get_array("removedFields").ok())
            .map(|fields| fields.iter().filter_map(|field| field.as_str().map(str::to_string)).collect())
            .unwrap_or_default(),
    }
}

// The change as it is kept for the document's history, when it is a change to a document.
pub fn observed_from(
    connection_id: &str,
    database: &str,
    collection: &str,
    change: &Change,
) -> Option<crate::observed::ObservedChange> {
    let document_id = change.document_key.as_ref()?.get("_id")?.clone();
    Some(crate::observed::ObservedChange {
        connection_id: connection_id.to_string(),
        database: database.to_string(),
        collection: collection.to_string(),
        document_id,
        at: change.at.unwrap_or_else(crate::history::now),
        operation: change.operation.clone(),
        full_document: change.full_document.clone(),
        updated_fields: change.updated_fields.clone(),
        removed_fields: change.removed_fields.clone(),
    })
}

// The operations to watch, as a $match on operationType; none means all of them.
pub fn pipeline_for(operations: &[String]) -> Vec<Document> {
    if operations.is_empty() {
        Vec::new()
    } else {
        vec![doc! { "$match": { "operationType": { "$in": operations } } }]
    }
}

// Starts watching; the changes arrive as CHANGE_EVENT, and STOPPED_EVENT ends them.
#[tauri::command]
pub async fn watch_collection<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    watch_id: String,
    operations: Vec<String>,
    full_document: bool,
) -> Result<(), String> {
    let collection = client_for(&state, &connection_id)?.database(&database_name).collection::<Document>(&collection_name);

    // The whole document is always asked for, so that what is seen can be kept for the document's history;
    // it is shown only when asked for.
    let watch = collection.watch().pipeline(pipeline_for(&operations)).full_document(FullDocumentType::UpdateLookup);
    // Opening the stream here reports a server without change streams to the caller at once.
    let mut stream = watch.await.map_err(|error| server_errors::describe("watch the changes", &error))?.with_type::<Document>();

    let id = watch_id.clone();
    let task = tauri::async_runtime::spawn(async move {
        let error = loop {
            match stream.next().await {
                Some(Ok(event)) => {
                    let mut change = change_from(&id, &event);
                    if let Some(seen) = observed_from(&connection_id, &database_name, &collection_name, &change) {
                        let _ = crate::observed::record(&app, seen);
                    }
                    // Inserts and replacements always carry the document; updates only when it was asked for.
                    if !full_document && change.operation == "update" {
                        change.full_document = None;
                    }
                    let _ = app.emit(CHANGE_EVENT, change);
                }
                Some(Err(error)) => break Some(server_errors::describe("watch the changes", &error)),
                None => break None,
            }
        };
        let _ = app.emit(STOPPED_EVENT, Stopped { watch_id: id, error });
    });

    let mut watches = state.watches.lock().map_err(|_| "Failed to lock the watches".to_string())?;
    if let Some(previous) = watches.insert(watch_id, task.inner().abort_handle()) {
        previous.abort();
    }
    Ok(())
}

#[tauri::command]
pub fn stop_watch(state: State<'_, AppState>, watch_id: String) -> Result<(), String> {
    if let Some(watch) = state.watches.lock().map_err(|_| "Failed to lock the watches".to_string())?.remove(&watch_id) {
        watch.abort();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::DateTime;

    #[test]
    fn changes_are_read_from_their_events() {
        let update = change_from(
            "w1",
            &doc! {
                "operationType": "update",
                "wallTime": DateTime::from_millis(42),
                "documentKey": { "_id": 7 },
                "updateDescription": { "updatedFields": { "status": "paid" }, "removedFields": ["draft"], "truncatedArrays": [] },
                "fullDocument": null,
            },
        );
        assert_eq!(
            update,
            Change {
                watch_id: "w1".into(),
                operation: "update".into(),
                at: Some(42),
                document_key: Some(serde_json::json!({ "_id": { "$numberInt": "7" } })),
                full_document: None,
                updated_fields: Some(serde_json::json!({ "status": "paid" })),
                removed_fields: vec!["draft".into()],
            }
        );

        let insert = change_from("w1", &doc! { "operationType": "insert", "documentKey": { "_id": 1 }, "fullDocument": { "_id": 1, "a": 2 } });
        assert_eq!(insert.full_document, Some(serde_json::json!({ "_id": { "$numberInt": "1" }, "a": { "$numberInt": "2" } })));
        assert_eq!(insert.updated_fields, None);

        assert_eq!(pipeline_for(&[]), Vec::<Document>::new());
        assert_eq!(pipeline_for(&["insert".into()]), vec![doc! { "$match": { "operationType": { "$in": ["insert"] } } }]);
    }
}
