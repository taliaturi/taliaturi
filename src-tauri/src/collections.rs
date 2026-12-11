use mongodb::{
    bson::{doc, Document},
    error::ErrorKind,
};
use serde::Deserialize;
use tauri::{AppHandle, Runtime, State};

use crate::{client_for, filters, import::validate_collection_name, server_errors, AppState};

const NAMESPACE_EXISTS: i32 = 48;

// A capped collection keeps a fixed amount of data and discards the oldest documents to make room.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CappedOptions {
    size_bytes: i64,
    max_documents: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewCollection {
    name: String,
    capped: Option<CappedOptions>,
}

fn build_create_command(collection: &NewCollection) -> Result<Document, String> {
    let name = collection.name.trim();
    validate_collection_name(name)?;

    let mut command = doc! { "create": name };

    if let Some(capped) = &collection.capped {
        if capped.size_bytes <= 0 {
            return Err("A capped collection needs a maximum size greater than zero".to_string());
        }

        command.insert("capped", true);
        command.insert("size", capped.size_bytes);

        if let Some(max_documents) = capped.max_documents {
            if max_documents <= 0 {
                return Err("The maximum number of documents must be greater than zero".to_string());
            }

            command.insert("max", max_documents);
        }
    }

    Ok(command)
}

#[tauri::command]
pub async fn create_collection(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection: NewCollection,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let command = build_create_command(&collection)?;
    let name = collection.name.trim();
    let database = client_for(&state, &connection_id)?.database(&database_name);

    let existing = database
        .list_collection_names().filter(doc! { "name": name })
        .await
        .map_err(|error| server_errors::describe("list the collections", &error))?;

    if !existing.is_empty() {
        return Err(format!("A collection named \"{name}\" already exists"));
    }

    database
        .run_command(command)
        .await
        .map_err(|error| server_errors::describe("create the collection", &error))?;

    Ok(())
}

// Deletes a collection or a view, with its documents and indexes.
#[tauri::command]
pub async fn drop_collection<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    // Also what keeps the server's own "system." collections out of reach.
    validate_collection_name(&collection_name)?;

    client_for(&state, &connection_id)?
        .database(&database_name)
        .collection::<Document>(&collection_name)
        .drop()
        .await
        .map_err(|error| server_errors::describe("delete the collection", &error))?;

    // Its saved filters have nothing left to apply to. Failing to tidy them up is not worth reporting.
    let _ = filters::forget_collection(&app, &state, &connection_id, &database_name, &collection_name);

    Ok(())
}

// Gives a collection another name in the same database, with its documents, indexes and options. Refused when a collection already has that name, rather than replacing it.
#[tauri::command]
pub async fn rename_collection<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    new_name: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let new_name = new_name.trim();
    validate_collection_name(&collection_name)?;
    validate_collection_name(new_name)?;

    if new_name == collection_name {
        return Err("The new name is the same as the current one".to_string());
    }

    let command = doc! {
        "renameCollection": filters::namespace(&database_name, &collection_name),
        "to": filters::namespace(&database_name, new_name),
        "dropTarget": false,
    };

    client_for(&state, &connection_id)?
        .database("admin")
        .run_command(command)
        .await
        .map_err(|error| match error.kind.as_ref() {
            ErrorKind::Command(command) if command.code == NAMESPACE_EXISTS => format!("A collection named \"{new_name}\" already exists"),
            _ => server_errors::describe("rename the collection", &error),
        })?;

    // Its saved filters go with it. Failing to move them is not worth reporting.
    let _ = filters::rename_collection(&app, &state, &connection_id, &database_name, &collection_name, new_name);

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn collection(name: &str, capped: Option<CappedOptions>) -> NewCollection {
        NewCollection { name: name.to_string(), capped }
    }

    #[test]
    fn a_plain_collection_needs_only_its_name() {
        assert_eq!(build_create_command(&collection("  orders ", None)).unwrap(), doc! { "create": "orders" });
    }

    #[test]
    fn a_capped_collection_carries_its_limits() {
        let with_both = collection("log", Some(CappedOptions { size_bytes: 1_048_576, max_documents: Some(1000) }));
        let size_only = collection("log", Some(CappedOptions { size_bytes: 4096, max_documents: None }));

        assert_eq!(
            build_create_command(&with_both).unwrap(),
            doc! { "create": "log", "capped": true, "size": 1_048_576_i64, "max": 1000_i64 }
        );
        assert_eq!(
            build_create_command(&size_only).unwrap(),
            doc! { "create": "log", "capped": true, "size": 4096_i64 }
        );
    }

    #[test]
    fn invalid_definitions_are_refused() {
        let invalid = [
            collection("", None),
            collection("a$b", None),
            collection("system.users", None),
            collection("log", Some(CappedOptions { size_bytes: 0, max_documents: None })),
            collection("log", Some(CappedOptions { size_bytes: 4096, max_documents: Some(0) })),
        ];

        for collection in &invalid {
            assert!(build_create_command(collection).is_err(), "{collection:?} should be refused");
        }
    }
}
