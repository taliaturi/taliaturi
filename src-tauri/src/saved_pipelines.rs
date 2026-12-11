use tauri::{AppHandle, Runtime, State};

use crate::{
    filters::{load_file, namespace, save_file, set_filters},
    AppState,
};

const FILE_NAME: &str = "saved_pipelines.json";

// The pipelines saved for a collection, laid out like its saved filters; their shape is the frontend's.
#[tauri::command]
pub fn get_saved_pipelines<R: Runtime>(
    app: AppHandle<R>,
    connection_id: String,
    database_name: String,
    collection_name: String,
) -> Result<serde_json::Value, String> {
    let mut store = load_file(&app, FILE_NAME)?;

    Ok(store
        .get_mut(&connection_id)
        .and_then(|collections| collections.remove(&namespace(&database_name, &collection_name)))
        .unwrap_or(serde_json::Value::Null))
}

#[tauri::command]
pub fn set_saved_pipelines<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    pipelines: serde_json::Value,
) -> Result<(), String> {
    let _guard = state.pipelines_file.lock().map_err(|_| "Failed to lock the saved pipelines".to_string())?;

    let mut store = load_file(&app, FILE_NAME)?;
    set_filters(&mut store, &connection_id, namespace(&database_name, &collection_name), pipelines);
    save_file(&app, FILE_NAME, &store)
}
