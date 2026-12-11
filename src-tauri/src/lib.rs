use mongodb::{
    bson::{doc, Bson},
    options::ClientOptions,
    Client,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{atomic::AtomicBool, Arc, Mutex, MutexGuard},
};
use tauri::{AppHandle, Manager, Runtime, State};

mod authz_move;
mod bulk;
mod cancellation;
mod clone;
mod copy;
mod collections;
mod connection_uri;
mod databases;
mod documents;
mod environments;
mod export;
mod export_documents;
mod filters;
mod history;
mod import;
mod import_documents;
mod indexes;
mod aggregate;
mod backups;
mod explain;
mod operations;
mod quality;
mod saved_pipelines;
mod performance;
mod profiler;
mod changes;
mod gridfs;
mod query_history;
mod validation;
mod relations;
mod schema;
mod search_indexes;
mod schema_compare;
mod shell;
mod sync;
mod references;
mod roles;
mod secrets;
mod ssh;
mod server_errors;
mod dry_run;
mod observed;
mod profile;
mod server_info;
mod stats;
mod users;
mod values;

#[cfg(all(test, feature = "integration-tests"))]
mod integration_tests;

use environments::Environment;
use secrets::{ConnectionRecord, Keyring, SecretStore};

#[derive(Default)]
struct AppState {
    clients: Mutex<HashMap<String, Client>>,
    // Held while the saved filters file is rewritten.
    filters_file: Mutex<()>,
    // Held while the change history file is written.
    history_file: Mutex<()>,
    // Held while the file of changes seen on watched collections is written.
    observed_file: Mutex<()>,
    // Which open connections are production ones, and which of those may write.
    write_locks: Mutex<environments::WriteLocks>,
    // Long operations in progress by id, each with the flag that asks it to stop.
    cancellations: Mutex<HashMap<String, Arc<AtomicBool>>>,
    // Held while the backup plans file is rewritten.
    backups_file: Mutex<()>,
    // Held while the saved pipelines file is rewritten.
    pipelines_file: Mutex<()>,
    // Held while the query history file is rewritten.
    query_history_file: Mutex<()>,
    // Backup plans running right now, so that one never runs twice at once.
    running_backups: Mutex<std::collections::HashSet<String>>,
    // SSH tunnels of the open connections that go through one; each closes when removed.
    tunnels: Mutex<HashMap<String, ssh::Tunnel>>,
    // Change streams being watched, by the id the frontend gave them.
    watches: Mutex<HashMap<String, tokio::task::AbortHandle>>,
}

// A connection as the frontend edits it. The string is kept in the system credential store,
// never in connections.json.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredConnection {
    id: String,
    name: String,
    connection_string: String,
    #[serde(default)]
    environment: Environment,
    #[serde(default)]
    ssh: Option<SshInput>,
}

// The SSH settings of a connection as the edit dialog sends them, with the password or key
// passphrase: the hidden placeholder keeps the saved one, nothing removes it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshInput {
    #[serde(flatten)]
    settings: ssh::SshSettings,
    #[serde(default)]
    secret: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionTest {
    // The SSH server's key, when the test went through one, so that it can be saved with the connection.
    ssh_host_key: Option<String>,
}

// A connection as shown in the edit dialog: its password never leaves the backend unless revealed.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EditableConnection {
    id: String,
    name: String,
    connection_string: String,
    // The placeholder standing in for the password, when there is one to hide.
    hidden_password: Option<&'static str>,
    environment: Environment,
    ssh: Option<ssh::SshSettings>,
    // True when a password or key passphrase is saved for the SSH server; it is never sent back.
    ssh_secret_saved: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionSummary {
    id: String,
    name: String,
    environment: Environment,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DatabaseInfo {
    name: String,
    size_on_disk: Option<f64>,
    empty: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CollectionInfo {
    name: String,
    #[serde(rename = "type")]
    collection_type: String,
    options: serde_json::Value,
}

// Where tests keep the application's files, so that they never touch the real data directory.
#[cfg(all(test, feature = "integration-tests"))]
struct TestDataDir(PathBuf);

fn app_data_file<R: Runtime>(app: &AppHandle<R>, file_name: &str) -> Result<PathBuf, String> {
    #[cfg(all(test, feature = "integration-tests"))]
    if let Some(dir) = app.try_state::<TestDataDir>() {
        return Ok(dir.0.join(file_name));
    }

    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Failed to resolve app data directory: {error}"))?;

    fs::create_dir_all(&dir).map_err(|error| format!("Failed to create app data directory: {error}"))?;

    Ok(dir.join(file_name))
}

fn load_connections(app: &AppHandle) -> Result<Vec<ConnectionRecord>, String> {
    let file_path = app_data_file(app, "connections.json")?;

    if !file_path.exists() {
        return Ok(Vec::new());
    }

    let contents =
        fs::read_to_string(&file_path).map_err(|error| format!("Failed to read connections: {error}"))?;

    serde_json::from_str::<Vec<ConnectionRecord>>(&contents)
        .map_err(|error| format!("Failed to parse connections: {error}"))
}

fn save_connections(app: &AppHandle, connections: &[ConnectionRecord]) -> Result<(), String> {
    let file_path = app_data_file(app, "connections.json")?;
    let json = serde_json::to_string_pretty(connections)
        .map_err(|error| format!("Failed to serialize connections: {error}"))?;

    fs::write(file_path, json).map_err(|error| format!("Failed to write connections: {error}"))
}

// Files written by earlier versions hold the connection strings in clear text: move them out.
fn migrate_stored_connections(app: &AppHandle) {
    let result = load_connections(app).and_then(|mut connections| {
        let (changed, errors) = secrets::migrate(&mut connections, &Keyring);

        if changed {
            save_connections(app, &connections)?;
        }

        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    });

    // Not fatal: connections that could not be moved keep working from the file.
    if let Err(error) = result {
        eprintln!("Could not move saved connection strings to the system credential store: {error}");
    }
}

fn get_clients<'a>(state: &'a State<AppState>) -> Result<MutexGuard<'a, HashMap<String, Client>>, String> {
    state
        .clients
        .lock()
        .map_err(|_| "Failed to acquire connection state lock".to_string())
}

fn client_for(state: &State<AppState>, connection_id: &str) -> Result<Client, String> {
    get_clients(state)?
        .get(connection_id)
        .cloned()
        .ok_or_else(|| "Connection not found".to_string())
}

#[tauri::command]
fn list_connections(app: AppHandle) -> Result<Vec<ConnectionSummary>, String> {
    let connections = load_connections(&app)?;

    Ok(connections
        .into_iter()
        .map(|connection| ConnectionSummary {
            id: connection.id,
            name: connection.name,
            environment: connection.environment,
        })
        .collect())
}

#[tauri::command]
fn get_connection(app: AppHandle, connection_id: String) -> Result<Option<EditableConnection>, String> {
    let Some(connection) = load_connections(&app)?
        .into_iter()
        .find(|connection| connection.id == connection_id)
    else {
        return Ok(None);
    };

    let connection_string = connection_uri::redact(&secrets::resolve(&connection, &Keyring)?);
    let hidden_password =
        connection_uri::has_hidden_password(&connection_string).then_some(connection_uri::HIDDEN_PASSWORD);

    let ssh_secret_saved = connection.ssh.is_some() && Keyring.get(&secrets::ssh_secret_id(&connection.id))?.is_some();

    Ok(Some(EditableConnection {
        id: connection.id,
        name: connection.name,
        connection_string,
        hidden_password,
        environment: connection.environment,
        ssh: connection.ssh,
        ssh_secret_saved,
    }))
}

// The saved connection string of a connection, if it exists.
fn saved_connection_string(app: &AppHandle, connection_id: &str) -> Result<Option<String>, String> {
    load_connections(app)?
        .iter()
        .find(|connection| connection.id == connection_id)
        .map(|connection| secrets::resolve(connection, &Keyring))
        .transpose()
}

// An edited connection string with the saved password put back where it is still hidden.
fn with_saved_password(
    app: &AppHandle,
    connection_id: Option<&str>,
    connection_string: &str,
) -> Result<String, String> {
    if !connection_string.contains(connection_uri::HIDDEN_PASSWORD) {
        return Ok(connection_string.to_string());
    }

    let saved = match connection_id {
        Some(connection_id) => saved_connection_string(app, connection_id)?,
        None => None,
    };

    connection_uri::restore(connection_string, saved.as_deref())
}

// Explicit request to see the password of a connection being edited.
#[tauri::command]
fn reveal_connection_string(
    app: AppHandle,
    connection_id: String,
    connection_string: String,
) -> Result<String, String> {
    with_saved_password(&app, Some(&connection_id), &connection_string)
}

#[tauri::command]
fn upsert_connection(app: AppHandle, state: State<'_, AppState>, connection: StoredConnection) -> Result<(), String> {
    if connection.id.trim().is_empty() {
        return Err("Connection id is required".to_string());
    }

    if connection.name.trim().is_empty() {
        return Err("Connection name is required".to_string());
    }

    if connection.connection_string.trim().is_empty() {
        return Err("Connection string is required".to_string());
    }

    let mut connections = load_connections(&app)?;
    let connection_string = with_saved_password(&app, Some(&connection.id), &connection.connection_string)?;

    if let Some(input) = &connection.ssh {
        input.settings.validate()?;
        ssh::tunnel_target(&connection_string)?;
    }

    // The secrets go in first: if that fails, nothing is recorded and nothing ends up in the file.
    Keyring.set(&connection.id, &connection_string)?;
    let ssh_secret_id = secrets::ssh_secret_id(&connection.id);
    match connection.ssh.as_ref().and_then(|input| input.secret.as_deref()) {
        Some(connection_uri::HIDDEN_PASSWORD) => {}
        Some(secret) if !secret.is_empty() && connection.ssh.is_some() => Keyring.set(&ssh_secret_id, secret)?,
        _ => Keyring.delete(&ssh_secret_id)?,
    }

    let record = ConnectionRecord {
        id: connection.id,
        name: connection.name,
        connection_string: None,
        environment: connection.environment,
        ssh: connection.ssh.map(|input| input.settings),
    };

    // A connection already open takes its new environment at once; marked production, it locks.
    if get_clients(&state)?.contains_key(&record.id) {
        environments::with_locks(&state, |locks| locks.set_environment(&record.id, record.environment))?;
    }

    if let Some(existing) = connections
        .iter_mut()
        .find(|existing_connection| existing_connection.id == record.id)
    {
        *existing = record;
    } else {
        connections.push(record);
    }

    save_connections(&app, &connections)
}

#[tauri::command]
fn delete_connection(app: AppHandle, state: State<'_, AppState>, connection_id: String) -> Result<(), String> {
    let mut connections = load_connections(&app)?;
    connections.retain(|connection| connection.id != connection_id);
    save_connections(&app, &connections)?;

    Keyring.delete(&connection_id)?;
    Keyring.delete(&secrets::ssh_secret_id(&connection_id))?;
    history::forget_connection(&app, &state, &connection_id)?;
    observed::forget_connection(&app, &state, &connection_id)?;
    filters::forget_connection(&app, &state, &connection_id)
}

#[tauri::command]
async fn test_connection(
    app: AppHandle,
    connection_string: String,
    // The connection being edited, whose saved password may still be hidden in the string.
    connection_id: Option<String>,
    ssh: Option<SshInput>,
) -> Result<ConnectionTest, String> {
    let connection_string = with_saved_password(&app, connection_id.as_deref(), &connection_string)?;

    let ssh = match ssh {
        Some(input) => {
            let secret = match (input.secret.as_deref(), connection_id.as_deref()) {
                (Some(connection_uri::HIDDEN_PASSWORD), Some(id)) => Keyring.get(&secrets::ssh_secret_id(id))?,
                (Some(connection_uri::HIDDEN_PASSWORD), None) => None,
                (secret, _) => secret.map(str::to_string),
            };
            Some((input.settings, secret))
        }
        None => None,
    };

    let (_client, tunnel) = connect_client(&connection_string, ssh.as_ref().map(|(settings, secret)| (settings, secret.as_deref()))).await?;

    Ok(ConnectionTest { ssh_host_key: tunnel.map(|tunnel| tunnel.host_key.clone()) })
}

// A client for a connection string, through an SSH tunnel when given one, checked by listing
// its databases. The tunnel must be kept as long as the client is used.
async fn connect_client(
    connection_string: &str,
    ssh: Option<(&ssh::SshSettings, Option<&str>)>,
) -> Result<(Client, Option<ssh::Tunnel>), String> {
    let (connection_string, tunnel) = match ssh {
        Some((settings, secret)) => {
            let target = ssh::tunnel_target(connection_string)?;
            let tunnel = ssh::open(settings, secret, target).await?;
            (ssh::through_tunnel(connection_string, tunnel.local_port)?, Some(tunnel))
        }
        None => (connection_string.to_string(), None),
    };

    let mut client_options = ClientOptions::parse(&connection_string)
        .await
        .map_err(|error| format!("URI parse error: {error}"))?;
    client_options.app_name = Some("Taliaturi".to_string());

    let client =
        Client::with_options(client_options).map_err(|error| format!("Mongo client error: {error}"))?;

    client
        .list_database_names()
        .await
        .map_err(|error| server_errors::describe("connect", &error))?;

    Ok((client, tunnel))
}

#[tauri::command]
async fn connect(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<(), String> {
    let (client, environment, tunnel) = open_client(&app, &connection_id).await?;

    environments::with_locks(&state, |locks| locks.set_environment(&connection_id, environment))?;
    let mut tunnels = state.tunnels.lock().map_err(|_| "Failed to acquire the tunnels lock".to_string())?;
    match tunnel {
        Some(tunnel) => tunnels.insert(connection_id.clone(), tunnel),
        None => tunnels.remove(&connection_id),
    };
    drop(tunnels);
    get_clients(&state)?.insert(connection_id, client);

    Ok(())
}

// A client for a saved connection, checked by listing its databases; also used away from the
// connections the user opened, such as by scheduled backups.
pub(crate) async fn open_client(
    app: &AppHandle,
    connection_id: &str,
) -> Result<(Client, Environment, Option<ssh::Tunnel>), String> {
    let connections = load_connections(app)?;
    let connection = connections
        .into_iter()
        .find(|stored_connection| stored_connection.id == connection_id)
        .ok_or_else(|| "Connection not found".to_string())?;

    let connection_string = secrets::resolve(&connection, &Keyring)?;
    let ssh_secret = match &connection.ssh {
        Some(_) => Keyring.get(&secrets::ssh_secret_id(connection_id))?,
        None => None,
    };

    let (client, tunnel) =
        connect_client(&connection_string, connection.ssh.as_ref().map(|settings| (settings, ssh_secret.as_deref()))).await?;

    // The first time through, the SSH server's key is recorded; from then on it must not change.
    if let (Some(tunnel), Some(settings)) = (&tunnel, &connection.ssh) {
        if settings.host_key.is_none() {
            remember_host_key(app, connection_id, &tunnel.host_key)?;
        }
    }

    Ok((client, connection.environment, tunnel))
}

fn remember_host_key(app: &AppHandle, connection_id: &str, host_key: &str) -> Result<(), String> {
    let mut connections = load_connections(app)?;
    if let Some(settings) = connections.iter_mut().find(|connection| connection.id == connection_id).and_then(|connection| connection.ssh.as_mut()) {
        settings.host_key = Some(host_key.to_string());
    }
    save_connections(app, &connections)
}

#[tauri::command]
fn disconnect(state: State<'_, AppState>, connection_id: String) -> Result<(), String> {
    get_clients(&state)?.remove(&connection_id);
    // After the client: closing the tunnel ends what still went through it.
    if let Ok(mut tunnels) = state.tunnels.lock() {
        tunnels.remove(&connection_id);
    }
    environments::with_locks(&state, |locks| locks.forget(&connection_id))?;
    Ok(())
}

#[tauri::command]
async fn get_databases(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<Vec<DatabaseInfo>, String> {
    let client = client_for(&state, &connection_id)?;

    let response = client
        .database("admin")
        .run_command(doc! { "listDatabases": 1 })
        .await
        .map_err(|error| server_errors::describe("get databases", &error))?;

    let databases = response
        .get_array("databases")
        .map_err(|error| format!("Failed to read databases response: {error}"))?;

    let mut output = Vec::new();
    for database in databases {
        let document = database
            .as_document()
            .ok_or_else(|| "Invalid database response".to_string())?;

        output.push(DatabaseInfo {
            name: document.get_str("name").unwrap_or_default().to_string(),
            // Servers report the size as a double or an integer depending on version.
            size_on_disk: match document.get("sizeOnDisk") {
                Some(Bson::Double(size)) => Some(*size),
                Some(Bson::Int64(size)) => Some(*size as f64),
                Some(Bson::Int32(size)) => Some(f64::from(*size)),
                _ => None,
            },
            empty: document.get_bool("empty").ok(),
        });
    }

    Ok(output)
}

#[tauri::command]
async fn get_collections(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
) -> Result<Vec<CollectionInfo>, String> {
    let client = client_for(&state, &connection_id)?;
    let database = client.database(&database_name);

    let mut cursor = match database.list_collections().await {
        Ok(cursor) => cursor,
        // A user allowed only some collections may not list the database's, but may still have the names and
        // kinds of those it can use; their options are not given that way.
        Err(error) if server_errors::is_unauthorized(&error) => {
            return authorized_collections(&database).await.map_err(|_| server_errors::describe("get collections", &error));
        }
        Err(error) => return Err(server_errors::describe("get collections", &error)),
    };

    let mut collections = Vec::new();

    while cursor.advance().await.map_err(|error| server_errors::describe("read collections", &error))? {
        let collection = cursor
            .deserialize_current()
            .map_err(|error| server_errors::describe("deserialize collection", &error))?;

        let options =
            serde_json::to_value(&collection.options).unwrap_or(serde_json::Value::Null);

        collections.push(CollectionInfo {
            name: collection.name,
            collection_type: format!("{:?}", collection.collection_type),
            options,
        });
    }

    Ok(collections)
}

// The collections the user has a privilege on, by name and kind only.
async fn authorized_collections(database: &mongodb::Database) -> Result<Vec<CollectionInfo>, mongodb::error::Error> {
    let reply = database
        .run_command(doc! { "listCollections": 1, "nameOnly": true, "authorizedCollections": true, "cursor": { "batchSize": 100_000 } })
        .await?;
    let entries = reply.get_document("cursor").and_then(|cursor| cursor.get_array("firstBatch")).map_err(mongodb::error::Error::custom)?;

    Ok(entries
        .iter()
        .filter_map(Bson::as_document)
        .map(|entry| CollectionInfo {
            name: entry.get_str("name").unwrap_or_default().to_string(),
            // The names the full listing gives, which the frontend tells the kinds apart by.
            collection_type: match entry.get_str("type").unwrap_or_default() {
                "view" => "View",
                "timeseries" => "Timeseries",
                _ => "Collection",
            }
            .to_string(),
            options: serde_json::json!({}),
        })
        .collect())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(AppState::default())
        .setup(|app| {
            migrate_stored_connections(app.handle());
            backups::start_scheduler(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_connections,
            get_connection,
            reveal_connection_string,
            upsert_connection,
            delete_connection,
            test_connection,
            connect,
            disconnect,
            get_databases,
            get_collections,
            documents::find_documents,
            documents::sample_documents,
            values::field_values,
            values::field_distribution,
            quality::field_quality,
            quality::find_duplicates,
            explain::explain_filter,
            backups::list_backup_plans,
            backups::save_backup_plan,
            backups::delete_backup_plan,
            backups::run_backup_now,
            backups::list_backup_files,
            schema_compare::compare_schemas,
            schema_compare::apply_schema_changes,
            sync::sync_collections,
            import_documents::inspect_documents_file,
            import_documents::preview_documents_import,
            import_documents::import_documents,
            history::list_changes,
            history::undo_change,
            history::redo_change,
            history::document_history,
            shell::preview_shell,
            profile::profile_columns,
            bulk::preview_bulk_change,
            bulk::bulk_change,
            references::find_referenced,
            references::find_referrers,
            environments::set_writes_unlocked,
            documents::update_field,
            documents::remove_field,
            documents::add_field,
            documents::rename_field,
            documents::update_document,
            documents::insert_document,
            documents::replace_document,
            documents::delete_document,
            export::export_database,
            export_documents::export_documents,
            clone::clone_database,
            copy::copy_documents,
            databases::create_database,
            databases::rename_database,
            databases::drop_database,
            collections::create_collection,
            collections::drop_collection,
            collections::rename_collection,
            stats::collection_stats,
            stats::database_stats,
            import::inspect_archive,
            import::import_database,
            cancellation::cancel_operation,
            users::list_users,
            users::create_user,
            users::update_user_roles,
            users::change_user_password,
            users::drop_user,
            roles::list_roles,
            roles::save_role,
            roles::drop_role,
            operations::current_operations,
            server_info::server_info,
            operations::kill_operation,
            aggregate::aggregate_preview,
            aggregate::aggregate_run,
            saved_pipelines::get_saved_pipelines,
            saved_pipelines::set_saved_pipelines,
            performance::server_metrics,
            profiler::profiler_settings,
            profiler::set_profiler,
            profiler::profiled_operations,
            validation::get_validation,
            validation::check_validation,
            validation::set_validation,
            relations::relation_diagram,
            search_indexes::list_search_indexes,
            search_indexes::create_search_index,
            search_indexes::update_search_index,
            search_indexes::drop_search_index,
            changes::watch_collection,
            changes::stop_watch,
            gridfs::list_gridfs_buckets,
            gridfs::list_gridfs_files,
            gridfs::upload_gridfs_file,
            gridfs::download_gridfs_file,
            gridfs::rename_gridfs_file,
            gridfs::delete_gridfs_file,
            query_history::list_query_history,
            query_history::record_query,
            query_history::remove_query,
            query_history::clear_query_history,
            shell::run_shell,
            schema::analyze_schema,
            indexes::list_indexes,
            indexes::create_index,
            indexes::drop_index,
            filters::get_collection_filters,
            filters::list_collection_filters,
            filters::set_collection_filters,
            filters::write_filters_file,
            filters::read_filters_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
