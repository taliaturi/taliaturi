use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use tauri::State;

use crate::AppState;

// Long operations (export, clone) register under an id chosen by the frontend and poll the flag
// they get back; `cancel_operation` raises it.

pub fn register(state: &State<AppState>, operation_id: &str) -> Result<Arc<AtomicBool>, String> {
    let cancel = Arc::new(AtomicBool::new(false));

    state
        .cancellations
        .lock()
        .map_err(|_| "Failed to acquire operation state lock".to_string())?
        .insert(operation_id.to_string(), cancel.clone());

    Ok(cancel)
}

pub fn unregister(state: &State<AppState>, operation_id: &str) {
    if let Ok(mut cancellations) = state.cancellations.lock() {
        cancellations.remove(operation_id);
    }
}

// Asks a running operation to stop. Unknown ids are ignored: the operation may just have finished.
#[tauri::command]
pub fn cancel_operation(state: State<'_, AppState>, operation_id: String) -> Result<(), String> {
    if let Some(cancel) = state
        .cancellations
        .lock()
        .map_err(|_| "Failed to acquire operation state lock".to_string())?
        .get(&operation_id)
    {
        cancel.store(true, Ordering::Relaxed);
    }

    Ok(())
}
