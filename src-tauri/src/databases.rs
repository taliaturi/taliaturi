use mongodb::{
    bson::{doc, Document},
    Client, Database,
};
use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, Runtime, State};

use crate::{
    server_errors,
    authz_move::{self, UserPassword},
    cancellation, client_for,
    clone::{copy_database, validate_database_name, CloneProgress},
    filters,
    import::validate_collection_name,
    AppState,
};

// Databases the server itself depends on: never renamed or deleted from here.
const SYSTEM_DATABASES: [&str; 3] = ["admin", "local", "config"];

fn refuse_system_database(name: &str, action: &str) -> Result<(), String> {
    if SYSTEM_DATABASES.contains(&name) {
        return Err(format!("The {name} database belongs to the server and can't be {action}"));
    }

    Ok(())
}

async fn refuse_existing_database(client: &Client, name: &str) -> Result<(), String> {
    let existing = client
        .list_database_names()
        .await
        .map_err(|error| server_errors::describe("list the databases", &error))?;

    // Names that differ only by case can't coexist on a deployment.
    if existing.iter().any(|other| other.eq_ignore_ascii_case(name)) {
        return Err(format!("A database named \"{name}\" already exists"));
    }

    Ok(())
}

// A database exists only while it holds a collection, so creating one means creating its first collection.
#[tauri::command]
pub async fn create_database(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let database_name = database_name.trim();
    let collection_name = collection_name.trim();

    validate_database_name(database_name)?;
    validate_collection_name(collection_name)?;

    let client = client_for(&state, &connection_id)?;
    refuse_existing_database(&client, database_name).await?;

    client
        .database(database_name)
        .run_command(doc! { "create": collection_name })
        .await
        .map_err(|error| server_errors::describe("create the database", &error))?;

    Ok(())
}

#[tauri::command]
pub async fn drop_database<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    refuse_system_database(&database_name, "deleted")?;

    client_for(&state, &connection_id)?
        .database(&database_name)
        .drop()
        .await
        .map_err(|error| server_errors::describe("delete the database", &error))?;

    // Its saved filters have nothing left to apply to. Failing to tidy them up is not worth reporting.
    let _ = filters::forget_database(&app, &state, &connection_id, &database_name);

    Ok(())
}

// Name of the first collection whose number of documents differs between the two databases, if any.
async fn first_difference(source: &Database, target: &Database) -> Result<Option<String>, String> {
    let collections = source
        .list_collection_names().filter(doc! { "type": { "$ne": "view" } })
        .await
        .map_err(|error| server_errors::describe("list the collections", &error))?;

    for name in collections.into_iter().filter(|name| !name.starts_with("system.")) {
        let count = |database: &Database| {
            let collection = database.collection::<Document>(&name);
            async move { collection.count_documents(doc! {}).await }
        };

        let (original, copy) = (count(source).await, count(target).await);

        match (original, copy) {
            (Ok(original), Ok(copy)) if original == copy => {}
            (Ok(_), Ok(_)) => return Ok(Some(name)),
            (Err(error), _) | (_, Err(error)) => return Err(server_errors::describe(&format!("count the documents of {name}"), &error)),
        }
    }

    Ok(None)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameSummary {
    collections: usize,
    documents: u64,
    indexes: usize,
    // True when the rename was stopped on request, while copying; nothing has changed in that case.
    cancelled: bool,
    // Users and user-defined roles recreated under the new name.
    users: Vec<String>,
    roles: Vec<String>,
    // Users left under the old name because the connection is authenticated as them.
    kept_users: Vec<String>,
    // What could not be tidied up after the rename succeeded.
    warnings: Vec<String>,
}

// MongoDB can't rename a database. This copies it under the new name and, only once the copy is
// complete and holds the same number of documents, deletes the original. Its users and
// user-defined roles are recreated under the new name when `move_users` is set.
#[tauri::command]
pub async fn rename_database<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    source_name: String,
    target_name: String,
    move_users: bool,
    // A new password for each user to move: the existing ones can't be read back from the server.
    users: Vec<UserPassword>,
    // Chosen by the caller, so that it can ask for the copy to be cancelled.
    operation_id: String,
    on_progress: Channel<CloneProgress>,
) -> Result<RenameSummary, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    refuse_system_database(&source_name, "renamed")?;

    let target_name = target_name.trim();
    validate_database_name(target_name)?;

    let client = client_for(&state, &connection_id)?;
    let source = client.database(&source_name);
    let target = client.database(target_name);

    // Before anything is copied: a rename that can't finish should not start.
    let authorization = if move_users {
        refuse_existing_database(&client, target_name).await?;
        Some(authz_move::prepare(&source, &target, &users).await?)
    } else {
        None
    };

    let cancel = cancellation::register(&state, &operation_id)?;
    let copied = copy_database(&client, &source_name, target_name, &cancel, &on_progress).await;

    // From here on stopping would leave two databases; the rest is quick and runs to the end.
    cancellation::unregister(&state, &operation_id);

    let copy = copied?;
    let mut summary = RenameSummary {
        collections: copy.collections,
        documents: copy.documents,
        indexes: copy.indexes,
        cancelled: copy.cancelled,
        users: Vec::new(),
        roles: Vec::new(),
        kept_users: Vec::new(),
        warnings: Vec::new(),
    };

    if summary.cancelled {
        return Ok(summary);
    }

    let _ = on_progress.send(CloneProgress::verifying(&source_name));

    // The copy is not a snapshot: anything written to the original while it ran may be missing.
    // Deleting the original then would lose it, so the rename is abandoned instead.
    let mut problem = match first_difference(&source, &target).await {
        Ok(None) => None,
        Ok(Some(collection)) => Some(format!(
            "{source_name} changed while it was being copied ({collection} no longer matches), so it was not renamed. Try again when nothing is writing to it."
        )),
        Err(error) => Some(format!("{error}. {source_name} was not renamed.")),
    };

    if problem.is_none() {
        if let Some(plan) = &authorization {
            // Recreated before the original goes, so a failure here still leaves everything as it was.
            problem = authz_move::create(&target, plan)
                .await
                .err()
                .map(|error| format!("{error}. {source_name} was not renamed."));
        }
    }

    if let Some(problem) = problem {
        let _ = target.drop().await;
        return Err(problem);
    }

    source.drop().await.map_err(|error| {
        format!("{source_name} was copied to {target_name}, but the original could not be deleted: {error}")
    })?;

    if let Some(plan) = authorization {
        summary.warnings = authz_move::remove_old(&source, &plan).await;
        summary.users = plan.user_names;
        summary.roles = plan.role_names;
        summary.kept_users = plan.kept_users;
    }

    let _ = filters::rename_database(&app, &state, &connection_id, &source_name, target_name);

    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_databases_are_protected() {
        for name in SYSTEM_DATABASES {
            assert!(refuse_system_database(name, "deleted").unwrap_err().contains("can't be deleted"));
        }

        assert!(refuse_system_database("shop", "deleted").is_ok());
        assert!(refuse_system_database("Admin", "renamed").is_ok());
    }
}
