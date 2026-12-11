use std::fs;

use serde_json::Value;
use tauri::{AppHandle, Runtime, State};

use crate::{app_data_file, AppState};

const FILE_NAME: &str = "query_history.json";
// The oldest queries go once there are more.
const MAX_ENTRIES: usize = 1000;

// The queries run, newest first. Their shape is the frontend's; "key" tells the same query apart.
fn load<R: Runtime>(app: &AppHandle<R>) -> Result<Vec<Value>, String> {
    let path = app_data_file(app, FILE_NAME)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(&path).map_err(|error| format!("Failed to read the query history: {error}"))?;
    match serde_json::from_str(&text) {
        Ok(Value::Array(entries)) => Ok(entries),
        _ => Err("The query history file is damaged".to_string()),
    }
}

fn save<R: Runtime>(app: &AppHandle<R>, entries: &[Value]) -> Result<(), String> {
    let json = serde_json::to_string(entries).map_err(|error| error.to_string())?;
    fs::write(app_data_file(app, FILE_NAME)?, json).map_err(|error| format!("Failed to save the query history: {error}"))
}

fn update<R: Runtime>(app: &AppHandle<R>, state: &State<AppState>, change: impl FnOnce(&mut Vec<Value>)) -> Result<(), String> {
    let _guard = state.query_history_file.lock().map_err(|_| "Failed to lock the query history".to_string())?;
    // A damaged file is started again rather than blocking every query from being remembered.
    let mut entries = load(app).unwrap_or_default();
    change(&mut entries);
    save(app, &entries)
}

// Puts a query first; the same query run before moves up instead of showing twice.
pub fn record(entries: &mut Vec<Value>, entry: Value) {
    let key = entry.get("key").cloned();
    if key.is_some() {
        entries.retain(|other| other.get("key") != key.as_ref());
    }
    entries.insert(0, entry);
    entries.truncate(MAX_ENTRIES);
}

#[tauri::command]
pub fn list_query_history<R: Runtime>(app: AppHandle<R>) -> Result<Vec<Value>, String> {
    load(&app)
}

#[tauri::command]
pub fn record_query<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, entry: Value) -> Result<(), String> {
    if !entry.is_object() {
        return Err("A query to remember is an object".to_string());
    }
    update(&app, &state, |entries| record(entries, entry))
}

#[tauri::command]
pub fn remove_query<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, id: String) -> Result<(), String> {
    update(&app, &state, |entries| entries.retain(|entry| entry.get("id").and_then(Value::as_str) != Some(&id)))
}

#[tauri::command]
pub fn clear_query_history<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>) -> Result<(), String> {
    update(&app, &state, Vec::clear)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_same_query_moves_up_and_the_oldest_go() {
        let mut entries = Vec::new();
        record(&mut entries, json!({ "id": "1", "key": "a" }));
        record(&mut entries, json!({ "id": "2", "key": "b" }));
        record(&mut entries, json!({ "id": "3", "key": "a" }));
        assert_eq!(entries, [json!({ "id": "3", "key": "a" }), json!({ "id": "2", "key": "b" })]);

        for n in 0..MAX_ENTRIES + 5 {
            record(&mut entries, json!({ "id": n.to_string(), "key": n.to_string() }));
        }
        assert_eq!(entries.len(), MAX_ENTRIES);
        assert_eq!(entries[0]["id"], (MAX_ENTRIES + 4).to_string());
    }
}
