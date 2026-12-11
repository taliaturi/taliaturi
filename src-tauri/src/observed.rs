use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Write},
    path::Path,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State};

use crate::{app_data_file, AppState};

// The changes seen on a collection while its changes were watched, whoever made them, kept so that a document's
// history shows what other applications did to it too. One JSON object per line; only the latest are kept.

const FILE_NAME: &str = "observed_changes.jsonl";
const MAX_CHANGES: usize = 5000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedChange {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    // Canonical Extended JSON of the document's _id.
    pub document_id: serde_json::Value,
    // Milliseconds since the epoch.
    pub at: i64,
    // "insert", "update", "replace" or "delete".
    pub operation: String,
    // The whole document as the server had it right after the change; none after a delete.
    pub full_document: Option<serde_json::Value>,
    pub updated_fields: Option<serde_json::Value>,
    #[serde(default)]
    pub removed_fields: Vec<String>,
}

fn read(path: &Path) -> Vec<ObservedChange> {
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_str(&line).ok())
        .collect()
}

fn rewrite(path: &Path, changes: &[ObservedChange]) -> Result<(), String> {
    let partial = path.with_extension("jsonl.part");
    let mut text = String::new();
    for change in changes {
        text.push_str(&serde_json::to_string(change).map_err(|error| format!("Failed to keep a change: {error}"))?);
        text.push('\n');
    }
    fs::write(&partial, text).map_err(|error| format!("Failed to keep a change: {error}"))?;
    fs::rename(&partial, path).map_err(|error| format!("Failed to keep a change: {error}"))
}

fn append(path: &Path, change: &ObservedChange) -> Result<(), String> {
    let text = serde_json::to_string(change).map_err(|error| format!("Failed to keep a change: {error}"))?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("Failed to keep a change: {error}"))?;
    writeln!(file, "{text}").map_err(|error| format!("Failed to keep a change: {error}"))?;

    // Trimmed only now and then, not at every change.
    let changes = read(path);
    if changes.len() > 2 * MAX_CHANGES {
        rewrite(path, &changes[changes.len() - MAX_CHANGES..])?;
    }
    Ok(())
}

fn with_file<R: Runtime, T>(app: &AppHandle<R>, action: impl FnOnce(&Path) -> Result<T, String>) -> Result<T, String> {
    let state = app.state::<AppState>();
    let _guard = state.observed_file.lock().map_err(|_| "Failed to lock the observed changes".to_string())?;
    action(&app_data_file(app, FILE_NAME)?)
}

// Keeps a change seen while watching. Only changes to documents are kept: inserts, updates, replacements, deletes.
pub fn record<R: Runtime>(app: &AppHandle<R>, change: ObservedChange) -> Result<(), String> {
    if !matches!(change.operation.as_str(), "insert" | "update" | "replace" | "delete") {
        return Ok(());
    }
    with_file(app, |path| append(path, &change))
}

// The changes seen to a document, oldest first.
pub fn of_document<R: Runtime>(
    app: &AppHandle<R>,
    connection_id: &str,
    database: &str,
    collection: &str,
    document_id: &serde_json::Value,
) -> Result<Vec<ObservedChange>, String> {
    with_file(app, |path| {
        Ok(read(path)
            .into_iter()
            .filter(|change| {
                change.connection_id == connection_id
                    && change.database == database
                    && change.collection == collection
                    && &change.document_id == document_id
            })
            .collect())
    })
}

// They hold document values, so they go with the connection.
pub fn forget_connection<R: Runtime>(app: &AppHandle<R>, _state: &State<AppState>, connection_id: &str) -> Result<(), String> {
    with_file(app, |path| {
        let changes = read(path);
        let kept: Vec<ObservedChange> = changes.iter().filter(|change| change.connection_id != connection_id).cloned().collect();
        if kept.len() == changes.len() {
            return Ok(());
        }
        rewrite(path, &kept)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn seen(id: i32, operation: &str) -> ObservedChange {
        ObservedChange {
            connection_id: "c1".into(),
            database: "shop".into(),
            collection: "orders".into(),
            document_id: json!({ "$numberInt": id.to_string() }),
            at: 1,
            operation: operation.into(),
            full_document: Some(json!({ "_id": { "$numberInt": id.to_string() } })),
            updated_fields: None,
            removed_fields: Vec::new(),
        }
    }

    #[test]
    fn seen_changes_are_kept_and_read_back_skipping_broken_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);

        append(&path, &seen(1, "insert")).unwrap();
        fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(b"not json\n").unwrap();
        append(&path, &seen(2, "update")).unwrap();

        assert_eq!(read(&path), [seen(1, "insert"), seen(2, "update")]);
    }

    #[test]
    fn only_the_latest_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);

        rewrite(&path, &vec![seen(1, "update"); 2 * MAX_CHANGES]).unwrap();
        append(&path, &seen(2, "update")).unwrap();

        let kept = read(&path);
        assert_eq!(kept.len(), MAX_CHANGES);
        assert_eq!(kept.last(), Some(&seen(2, "update")));
    }
}
