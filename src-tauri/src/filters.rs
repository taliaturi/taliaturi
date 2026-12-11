use std::{collections::BTreeMap, fs, path::Path};

use tauri::{AppHandle, Runtime, State};

use crate::{app_data_file, AppState};

const FILE_NAME: &str = "collection_filters.json";
// Filters are small; a file far larger than any set of them is not one.
const MAX_SHARED_FILE_BYTES: u64 = 5 * 1024 * 1024;

// connection id -> "database.collection" -> saved and recent filters of that collection.
// The filters themselves are opaque here: the frontend owns their shape.
pub(crate) type Store = BTreeMap<String, BTreeMap<String, serde_json::Value>>;

// Database names can't contain a dot, so the first one always separates the two parts.
pub(crate) fn namespace(database_name: &str, collection_name: &str) -> String {
    format!("{database_name}.{collection_name}")
}

pub(crate) fn set_filters(store: &mut Store, connection_id: &str, namespace: String, filters: serde_json::Value) {
    if filters.is_null() {
        if let Some(collections) = store.get_mut(connection_id) {
            collections.remove(&namespace);

            if collections.is_empty() {
                store.remove(connection_id);
            }
        }
    } else {
        store.entry(connection_id.to_string()).or_default().insert(namespace, filters);
    }
}

fn load<R: Runtime>(app: &AppHandle<R>) -> Result<Store, String> {
    load_file(app, FILE_NAME)
}

// The stores of saved filters and of saved pipelines share this layout.
pub(crate) fn load_file<R: Runtime>(app: &AppHandle<R>, file_name: &str) -> Result<Store, String> {
    let file_path = app_data_file(app, file_name)?;

    if !file_path.exists() {
        return Ok(Store::new());
    }

    let contents =
        fs::read_to_string(&file_path).map_err(|error| format!("Failed to read saved filters: {error}"))?;

    serde_json::from_str(&contents).map_err(|error| format!("Failed to parse saved filters: {error}"))
}

fn save<R: Runtime>(app: &AppHandle<R>, store: &Store) -> Result<(), String> {
    save_file(app, FILE_NAME, store)
}

pub(crate) fn save_file<R: Runtime>(app: &AppHandle<R>, file_name: &str, store: &Store) -> Result<(), String> {
    let file_path = app_data_file(app, file_name)?;
    let json = serde_json::to_string_pretty(store)
        .map_err(|error| format!("Failed to serialize saved filters: {error}"))?;

    fs::write(file_path, json).map_err(|error| format!("Failed to write saved filters: {error}"))
}

// Read-modify-write of the whole file, serialized so concurrent saves can't lose each other's changes.
fn update<R: Runtime>(app: &AppHandle<R>, state: &State<AppState>, change: impl FnOnce(&mut Store)) -> Result<(), String> {
    let _guard = state
        .filters_file
        .lock()
        .map_err(|_| "Failed to acquire saved filters lock".to_string())?;

    let mut store = load(app)?;
    change(&mut store);
    save(app, &store)
}

#[tauri::command]
pub fn get_collection_filters<R: Runtime>(
    app: AppHandle<R>,
    connection_id: String,
    database_name: String,
    collection_name: String,
) -> Result<serde_json::Value, String> {
    let mut store = load(&app)?;

    Ok(store
        .get_mut(&connection_id)
        .and_then(|collections| collections.remove(&namespace(&database_name, &collection_name)))
        .unwrap_or(serde_json::Value::Null))
}

// Everything that is stored, for views that span collections (such as the command palette).
#[tauri::command]
pub fn list_collection_filters<R: Runtime>(app: AppHandle<R>) -> Result<serde_json::Value, String> {
    serde_json::to_value(load(&app)?).map_err(|error| format!("Failed to serialize saved filters: {error}"))
}

#[tauri::command]
pub fn set_collection_filters<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filters: serde_json::Value,
) -> Result<(), String> {
    update(&app, &state, |store| {
        set_filters(store, &connection_id, namespace(&database_name, &collection_name), filters)
    })
}

// Writes saved filters exported for a team, as the frontend shaped them.
#[tauri::command]
pub fn write_filters_file(path: String, contents: serde_json::Value) -> Result<(), String> {
    let json = serde_json::to_string_pretty(&contents).map_err(|error| format!("Failed to prepare the file: {error}"))?;

    fs::write(&path, json).map_err(|error| format!("Failed to write {path}: {error}"))
}

// Reads a file of exported filters; the frontend checks what it holds.
#[tauri::command]
pub fn read_filters_file(path: String) -> Result<String, String> {
    read_shared_file(Path::new(&path))
}

fn read_shared_file(path: &Path) -> Result<String, String> {
    let shown = path.display();
    let size = fs::metadata(path).map_err(|error| format!("Failed to read {shown}: {error}"))?.len();

    if size > MAX_SHARED_FILE_BYTES {
        return Err(format!("{shown} is too large to hold saved filters."));
    }

    fs::read_to_string(path).map_err(|error| format!("Failed to read {shown}: {error}"))
}

pub fn forget_connection<R: Runtime>(app: &AppHandle<R>, state: &State<AppState>, connection_id: &str) -> Result<(), String> {
    update(app, state, |store| {
        store.remove(connection_id);
    })
}

// Moves the filters of every collection of a database to another database name; `None` drops them.
fn move_database(store: &mut Store, connection_id: &str, database_name: &str, new_name: Option<&str>) {
    let Some(collections) = store.get_mut(connection_id) else {
        return;
    };

    let prefix = format!("{database_name}.");
    let moved: Vec<String> = collections.keys().filter(|key| key.starts_with(&prefix)).cloned().collect();

    for key in moved {
        if let (Some(filters), Some(new_name)) = (collections.remove(&key), new_name) {
            collections.insert(format!("{new_name}.{}", &key[prefix.len()..]), filters);
        }
    }

    if collections.is_empty() {
        store.remove(connection_id);
    }
}

pub fn forget_collection<R: Runtime>(
    app: &AppHandle<R>,
    state: &State<AppState>,
    connection_id: &str,
    database_name: &str,
    collection_name: &str,
) -> Result<(), String> {
    update(app, state, |store| {
        set_filters(store, connection_id, namespace(database_name, collection_name), serde_json::Value::Null)
    })
}

pub fn rename_collection<R: Runtime>(
    app: &AppHandle<R>,
    state: &State<AppState>,
    connection_id: &str,
    database_name: &str,
    collection_name: &str,
    new_name: &str,
) -> Result<(), String> {
    update(app, state, |store| move_collection(store, connection_id, database_name, collection_name, new_name))
}

fn move_collection(store: &mut Store, connection_id: &str, database_name: &str, collection_name: &str, new_name: &str) {
    let Some(filters) =
        store.get_mut(connection_id).and_then(|collections| collections.remove(&namespace(database_name, collection_name)))
    else {
        return;
    };

    set_filters(store, connection_id, namespace(database_name, new_name), filters);
}

pub fn forget_database<R: Runtime>(
    app: &AppHandle<R>,
    state: &State<AppState>,
    connection_id: &str,
    database_name: &str,
) -> Result<(), String> {
    update(app, state, |store| move_database(store, connection_id, database_name, None))
}

pub fn rename_database<R: Runtime>(
    app: &AppHandle<R>,
    state: &State<AppState>,
    connection_id: &str,
    database_name: &str,
    new_name: &str,
) -> Result<(), String> {
    update(app, state, |store| move_database(store, connection_id, database_name, Some(new_name)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn filters_are_stored_per_connection_and_collection() {
        let mut store = Store::new();

        set_filters(&mut store, "a", namespace("shop", "orders"), json!({ "saved": [1] }));
        set_filters(&mut store, "a", namespace("shop", "audit.log"), json!({ "saved": [2] }));
        set_filters(&mut store, "b", namespace("shop", "orders"), json!({ "saved": [3] }));

        assert_eq!(store["a"]["shop.orders"], json!({ "saved": [1] }));
        assert_eq!(store["a"]["shop.audit.log"], json!({ "saved": [2] }));
        assert_eq!(store["b"]["shop.orders"], json!({ "saved": [3] }));
    }

    #[test]
    fn saving_again_replaces_the_previous_value() {
        let mut store = Store::new();

        set_filters(&mut store, "a", namespace("shop", "orders"), json!({ "saved": [1] }));
        set_filters(&mut store, "a", namespace("shop", "orders"), json!({ "saved": [] }));

        assert_eq!(store["a"]["shop.orders"], json!({ "saved": [] }));
    }

    #[test]
    fn filters_follow_a_renamed_database() {
        let mut store = Store::new();

        set_filters(&mut store, "a", namespace("shop", "orders"), json!(1));
        set_filters(&mut store, "a", namespace("shop", "audit.log"), json!(2));
        set_filters(&mut store, "a", namespace("shop2", "orders"), json!(3));
        set_filters(&mut store, "b", namespace("shop", "orders"), json!(4));

        move_database(&mut store, "a", "shop", Some("store"));

        assert_eq!(store["a"].keys().collect::<Vec<_>>(), ["shop2.orders", "store.audit.log", "store.orders"]);
        assert_eq!(store["a"]["store.audit.log"], json!(2));
        assert_eq!(store["b"]["shop.orders"], json!(4));
    }

    #[test]
    fn filters_follow_a_renamed_collection() {
        let mut store = Store::new();

        set_filters(&mut store, "a", namespace("shop", "orders"), json!(1));
        set_filters(&mut store, "a", namespace("shop", "orders.archive"), json!(2));

        move_collection(&mut store, "a", "shop", "orders", "sales");
        move_collection(&mut store, "a", "shop", "missing", "other");

        assert_eq!(store["a"].keys().collect::<Vec<_>>(), ["shop.orders.archive", "shop.sales"]);
        assert_eq!(store["a"]["shop.sales"], json!(1));
    }

    #[test]
    fn filters_of_a_deleted_database_are_dropped() {
        let mut store = Store::new();

        set_filters(&mut store, "a", namespace("shop", "orders"), json!(1));
        set_filters(&mut store, "a", namespace("shop2", "orders"), json!(2));
        set_filters(&mut store, "b", namespace("shop", "orders"), json!(3));

        move_database(&mut store, "a", "shop", None);
        move_database(&mut store, "b", "shop", None);
        move_database(&mut store, "missing", "shop", None);

        assert_eq!(store["a"].keys().collect::<Vec<_>>(), ["shop2.orders"]);
        assert!(!store.contains_key("b"));
    }

    #[test]
    fn shared_files_are_written_and_read_back() {
        let path = std::env::temp_dir().join(format!("taliaturi-filters-{}.json", std::process::id()));
        let contents = json!({ "format": "taliaturi.savedFilters", "filters": [] });

        write_filters_file(path.display().to_string(), contents.clone()).unwrap();
        let read: serde_json::Value = serde_json::from_str(&read_shared_file(&path).unwrap()).unwrap();
        assert_eq!(read, contents);

        fs::remove_file(&path).unwrap();
        assert!(read_shared_file(&path).is_err());
    }

    #[test]
    fn null_removes_the_entry_and_empty_connections() {
        let mut store = Store::new();

        set_filters(&mut store, "a", namespace("shop", "orders"), json!({ "saved": [1] }));
        set_filters(&mut store, "a", namespace("shop", "orders"), serde_json::Value::Null);
        set_filters(&mut store, "missing", namespace("shop", "orders"), serde_json::Value::Null);

        assert!(store.is_empty());
    }
}
