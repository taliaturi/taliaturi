use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Write},
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Runtime, State};

use crate::{app_data_file, documents, AppState};

// The changes made to documents from the application, kept so that they can be looked back on and undone.
// One JSON object per line: a change, or a note that a change was undone. Only the latest changes are kept.

const FILE_NAME: &str = "change_history.jsonl";
const MAX_CHANGES: usize = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    SetValue,
    RemoveField,
    AddField,
    // `path` is where the field was, `to` where it is after the rename.
    RenameField,
    ReplaceDocument,
    InsertDocument,
    DeleteDocument,
    // One change to every document a filter matched; see bulk.rs.
    BulkChange,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub id: String,
    // Milliseconds since the Unix epoch.
    pub at: i64,
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    // Canonical Extended JSON of the document's _id.
    pub document_id: serde_json::Value,
    pub kind: ChangeKind,
    // The field changed, for the changes to a single field.
    pub path: Option<String>,
    // Where a renamed field went.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    // Canonical Extended JSON of the field or document before and after the change; absent when there was none.
    pub before: Option<serde_json::Value>,
    pub after: Option<serde_json::Value>,
    #[serde(default)]
    pub undone_at: Option<i64>,
    // What an undo could not do, when it could not do all of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(untagged)]
enum Line {
    Undone {
        undone: String,
        at: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    // A change undone and then made again.
    Redone {
        redone: String,
        at: i64,
    },
    Change(Box<Change>),
}

// When a change was undone, or made again after that.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reversal {
    pub change_id: String,
    pub at: i64,
    pub redo: bool,
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

// Changes made without an id from the caller get one here.
pub fn new_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!("{:x}-{:x}", now(), NEXT.fetch_add(1, Ordering::Relaxed))
}

// Oldest first, each with whether it was undone. Lines that can't be read are skipped.
fn read(path: &Path) -> Vec<Change> {
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };

    let mut changes: Vec<Change> = Vec::new();

    for line in BufReader::new(file).lines().map_while(Result::ok) {
        match serde_json::from_str::<Line>(&line) {
            Ok(Line::Change(change)) => changes.push(*change),
            Ok(Line::Undone { undone, at, note }) => {
                if let Some(change) = changes.iter_mut().rev().find(|change| change.id == undone) {
                    change.undone_at = Some(at);
                    change.note = note;
                }
            }
            Ok(Line::Redone { redone, .. }) => {
                if let Some(change) = changes.iter_mut().rev().find(|change| change.id == redone) {
                    change.undone_at = None;
                    change.note = None;
                }
            }
            Err(_) => {}
        }
    }

    changes
}

// The changes as they were made, oldest first, and every undo and redo of them in the order they happened.
fn read_with_reversals(path: &Path) -> (Vec<Change>, Vec<Reversal>) {
    let Ok(file) = File::open(path) else {
        return (Vec::new(), Vec::new());
    };

    let mut changes = Vec::new();
    let mut reversals = Vec::new();

    for line in BufReader::new(file).lines().map_while(Result::ok) {
        match serde_json::from_str::<Line>(&line) {
            Ok(Line::Change(change)) => changes.push(*change),
            Ok(Line::Undone { undone, at, .. }) => reversals.push(Reversal { change_id: undone, at, redo: false }),
            Ok(Line::Redone { redone, at }) => reversals.push(Reversal { change_id: redone, at, redo: true }),
            Err(_) => {}
        }
    }

    (changes, reversals)
}

// A bulk change as it touched one document: that document before and after, or None when it isn't one of them.
fn bulk_change_of(change: &Change, document_id: &serde_json::Value) -> Option<Change> {
    let find = |snapshot: &Option<serde_json::Value>| {
        snapshot
            .as_ref()?
            .get("documents")?
            .as_array()?
            .iter()
            .find(|document| document.get("_id") == Some(document_id))
            .cloned()
    };
    let before = find(&change.before)?;

    Some(Change {
        document_id: document_id.clone(),
        before: Some(before),
        after: find(&change.after),
        ..change.clone()
    })
}

// Everything known to have happened to a document: the changes made here, with their undos and redos, and
// the changes seen while its collection was watched, whoever made them. Oldest first.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentHistory {
    changes: Vec<Change>,
    reversals: Vec<Reversal>,
    observed: Vec<crate::observed::ObservedChange>,
}

#[tauri::command]
pub fn document_history<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    document_id: serde_json::Value,
) -> Result<DocumentHistory, String> {
    let (all, reversals) = with_file(&app, &state, |path| Ok(read_with_reversals(path)))?;

    let changes: Vec<Change> = all
        .iter()
        .filter(|change| {
            change.connection_id == connection_id && change.database == database_name && change.collection == collection_name
        })
        .filter_map(|change| {
            if change.kind == ChangeKind::BulkChange {
                bulk_change_of(change, &document_id)
            } else {
                (change.document_id == document_id).then(|| change.clone())
            }
        })
        .collect();
    let reversals =
        reversals.into_iter().filter(|reversal| changes.iter().any(|change| change.id == reversal.change_id)).collect();
    let observed = crate::observed::of_document(&app, &connection_id, &database_name, &collection_name, &document_id)?;

    Ok(DocumentHistory { changes, reversals, observed })
}

// Rewrites the file with these changes only, through a temporary file so a failure leaves the old one.
fn rewrite(path: &Path, changes: &[Change]) -> Result<(), String> {
    let partial = path.with_extension("jsonl.part");
    let mut text = String::new();

    for change in changes {
        let line = serde_json::to_string(change).map_err(|error| format!("Failed to write the change history: {error}"))?;
        text.push_str(&line);
        text.push('\n');
    }

    fs::write(&partial, text).map_err(|error| format!("Failed to write the change history: {error}"))?;
    fs::rename(&partial, path).map_err(|error| format!("Failed to write the change history: {error}"))
}

fn append(path: &Path, line: &Line) -> Result<(), String> {
    let text = serde_json::to_string(line).map_err(|error| format!("Failed to write the change history: {error}"))?;

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("Failed to open the change history: {error}"))?;

    writeln!(file, "{text}").map_err(|error| format!("Failed to write the change history: {error}"))
}

fn with_file<R: Runtime, T>(
    app: &AppHandle<R>,
    state: &State<AppState>,
    action: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    let _guard = state
        .history_file
        .lock()
        .map_err(|_| "Failed to acquire change history lock".to_string())?;

    action(&app_data_file(app, FILE_NAME)?)
}

// Adds a change. Every so often the file is trimmed to the latest changes.
pub fn record<R: Runtime>(app: &AppHandle<R>, state: &State<AppState>, change: Change) -> Result<(), String> {
    with_file(app, state, |path| {
        append(path, &Line::Change(Box::new(change)))?;

        let changes = read(path);
        if changes.len() > 2 * MAX_CHANGES {
            rewrite(path, &changes[changes.len() - MAX_CHANGES..])?;
        }

        Ok(())
    })
}

// The history holds document values, so it goes with the connection.
pub fn forget_connection<R: Runtime>(app: &AppHandle<R>, state: &State<AppState>, connection_id: &str) -> Result<(), String> {
    with_file(app, state, |path| {
        let changes = read(path);
        let kept: Vec<Change> = changes.iter().filter(|change| change.connection_id != connection_id).cloned().collect();

        if kept.len() == changes.len() {
            return Ok(());
        }

        rewrite(path, &kept)
    })
}

// The changes made to a collection, newest first.
#[tauri::command]
pub fn list_changes<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    limit: usize,
) -> Result<Vec<Change>, String> {
    with_file(&app, &state, |path| {
        Ok(read(path)
            .into_iter()
            .rev()
            .filter(|change| {
                change.connection_id == connection_id
                    && change.database == database_name
                    && change.collection == collection_name
            })
            .take(limit)
            .collect())
    })
}

// Puts back what a change replaced, provided nothing has changed it again since. Returns the change, marked undone.
#[tauri::command]
pub async fn undo_change<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    change_id: String,
) -> Result<Change, String> {
    let mut change = with_file(&app, &state, |path| Ok(read(path)))?
        .into_iter()
        .rev()
        .find(|change| change.id == change_id)
        .ok_or_else(|| "This change is no longer in the history.".to_string())?;

    if change.undone_at.is_some() {
        return Err("This change was already undone.".to_string());
    }

    crate::environments::ensure_writable(&state, &change.connection_id)?;

    let note = documents::reverse(&state, &change).await?;

    let at = now();
    with_file(&app, &state, |path| {
        append(path, &Line::Undone { undone: change.id.clone(), at, note: note.clone() })
    })?;
    change.undone_at = Some(at);
    change.note = note;

    Ok(change)
}

// The change that makes `change` again once undone, as `reverse` applies it: what it left and what
// it found swapped, an insert for a delete, an addition for a removal, a rename back.
fn inverse(change: &Change) -> Change {
    let mut inverse = change.clone();

    match change.kind {
        ChangeKind::RenameField => {
            // The field is back where it was, and goes again where the change put it.
            inverse.path = change.to.clone();
            inverse.to = change.path.clone();
            return inverse;
        }
        ChangeKind::RemoveField => inverse.kind = ChangeKind::AddField,
        ChangeKind::AddField => inverse.kind = ChangeKind::RemoveField,
        ChangeKind::InsertDocument => inverse.kind = ChangeKind::DeleteDocument,
        ChangeKind::DeleteDocument => inverse.kind = ChangeKind::InsertDocument,
        ChangeKind::SetValue | ChangeKind::ReplaceDocument | ChangeKind::BulkChange => {}
    }

    inverse.before = change.after.clone();
    inverse.after = change.before.clone();
    inverse
}

const CHANGED_SINCE_UNDO: &str =
    "This was changed again after the change was undone. Edit it by hand, or undo the later changes first.";

// Makes again a change that was undone, provided nothing has changed what the undo put back.
// Returns the change, no longer marked undone.
#[tauri::command]
pub async fn redo_change<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    change_id: String,
) -> Result<Change, String> {
    let mut change = with_file(&app, &state, |path| Ok(read(path)))?
        .into_iter()
        .rev()
        .find(|change| change.id == change_id)
        .ok_or_else(|| "This change is no longer in the history.".to_string())?;

    if change.undone_at.is_none() {
        return Err("This change wasn't undone, so there is nothing to make again.".to_string());
    }

    crate::environments::ensure_writable(&state, &change.connection_id)?;

    documents::reverse(&state, &inverse(&change)).await.map_err(|error| {
        if error == documents::CHANGED_SINCE {
            CHANGED_SINCE_UNDO.to_string()
        } else {
            error
        }
    })?;

    let at = now();
    with_file(&app, &state, |path| append(path, &Line::Redone { redone: change.id.clone(), at }))?;
    change.undone_at = None;
    change.note = None;

    Ok(change)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn change(id: &str, connection_id: &str) -> Change {
        Change {
            id: id.to_string(),
            at: 1,
            connection_id: connection_id.to_string(),
            database: "shop".to_string(),
            collection: "orders".to_string(),
            document_id: json!({ "$oid": "507f1f77bcf86cd799439011" }),
            kind: ChangeKind::SetValue,
            path: Some("status".to_string()),
            to: None,
            before: Some(json!("new")),
            after: Some(json!("paid")),
            undone_at: None,
            note: None,
        }
    }

    #[test]
    fn changes_and_undo_notes_are_read_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);

        append(&path, &Line::Change(Box::new(change("a", "c1")))).unwrap();
        append(&path, &Line::Change(Box::new(change("b", "c1")))).unwrap();
        append(&path, &Line::Undone { undone: "a".to_string(), at: 9, note: None }).unwrap();
        fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(b"not json\n").unwrap();

        let changes = read(&path);

        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].undone_at, Some(9));
        assert_eq!(changes[1], change("b", "c1"));
    }

    #[test]
    fn a_rewrite_keeps_what_it_is_given_and_the_undone_marks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let mut undone = change("a", "c1");
        undone.undone_at = Some(5);

        rewrite(&path, &[undone.clone(), change("b", "c2")]).unwrap();

        assert_eq!(read(&path), [undone, change("b", "c2")]);
        assert!(!path.with_extension("jsonl.part").exists());
    }

    #[test]
    fn a_redone_change_is_no_longer_undone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);

        append(&path, &Line::Change(Box::new(change("a", "c1")))).unwrap();
        append(&path, &Line::Undone { undone: "a".to_string(), at: 9, note: Some("partly".to_string()) }).unwrap();
        append(&path, &Line::Redone { redone: "a".to_string(), at: 10 }).unwrap();

        assert_eq!(read(&path), [change("a", "c1")]);
    }

    #[test]
    fn a_change_is_made_again_by_reversing_its_inverse() {
        let set = change("a", "c1");
        let inverse_set = inverse(&set);
        assert_eq!((inverse_set.before, inverse_set.after), (set.after.clone(), set.before.clone()));

        let removed = Change { kind: ChangeKind::RemoveField, after: None, ..change("b", "c1") };
        let added_back = inverse(&removed);
        assert_eq!(added_back.kind, ChangeKind::AddField);
        assert_eq!(added_back.after, removed.before);

        let deleted = Change { kind: ChangeKind::DeleteDocument, before: Some(json!({ "_id": 1 })), after: None, ..change("c", "c1") };
        let inserted_back = inverse(&deleted);
        assert_eq!(inserted_back.kind, ChangeKind::InsertDocument);
        assert_eq!(inserted_back.after, Some(json!({ "_id": 1 })));

        let renamed = Change {
            kind: ChangeKind::RenameField,
            path: Some("mail".to_string()),
            to: Some("email".to_string()),
            ..change("d", "c1")
        };
        let renamed_again = inverse(&renamed);
        assert_eq!((renamed_again.path.as_deref(), renamed_again.to.as_deref()), (Some("email"), Some("mail")));
        assert_eq!(renamed_again.after, renamed.after);
    }

    #[test]
    fn undos_and_redos_are_read_in_order_with_their_times() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);

        append(&path, &Line::Change(Box::new(change("a", "c1")))).unwrap();
        append(&path, &Line::Undone { undone: "a".to_string(), at: 9, note: None }).unwrap();
        append(&path, &Line::Redone { redone: "a".to_string(), at: 12 }).unwrap();

        let (changes, reversals) = read_with_reversals(&path);
        assert_eq!(changes, [change("a", "c1")]);
        assert_eq!(
            reversals,
            [
                Reversal { change_id: "a".to_string(), at: 9, redo: false },
                Reversal { change_id: "a".to_string(), at: 12, redo: true },
            ]
        );
    }

    #[test]
    fn a_bulk_change_is_seen_as_it_touched_one_document() {
        let bulk = Change {
            kind: ChangeKind::BulkChange,
            document_id: serde_json::Value::Null,
            before: Some(json!({ "documents": [{ "_id": 1, "s": "a" }, { "_id": 2, "s": "a" }] })),
            after: Some(json!({ "documents": [{ "_id": 2, "s": "b" }] })),
            ..change("a", "c1")
        };

        let second = bulk_change_of(&bulk, &json!(2)).unwrap();
        assert_eq!((second.before, second.after), (Some(json!({ "_id": 2, "s": "a" })), Some(json!({ "_id": 2, "s": "b" }))));
        assert_eq!(bulk_change_of(&bulk, &json!(1)).unwrap().after, None);
        assert!(bulk_change_of(&bulk, &json!(3)).is_none());
    }

    #[test]
    fn a_missing_file_is_an_empty_history() {
        assert!(read(Path::new("does/not/exist.jsonl")).is_empty());
    }

    #[test]
    fn ids_are_unique() {
        assert_ne!(new_id(), new_id());
    }
}
