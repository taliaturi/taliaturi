use std::time::Duration;

use mongodb::{
    bson::{doc, Bson, Document},
    options::{CountOptions, FindOneAndReplaceOptions, FindOneAndUpdateOptions, FindOptions, ReturnDocument, UpdateModifications},
    Collection,
};
use serde::Serialize;
use tauri::{AppHandle, Runtime, State};

use crate::{
    client_for,
    history::{self, Change, ChangeKind},
    server_errors, AppState,
};

const MAX_PAGE_SIZE: i64 = 500;
const FIND_TIMEOUT: Duration = Duration::from_secs(30);
const COUNT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_SAMPLE_SIZE: i64 = 1000;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentPage {
    // Canonical Extended JSON, so the frontend keeps every BSON type intact.
    documents: Vec<serde_json::Value>,
    // None when the count did not finish in time.
    total: Option<u64>,
}

// Parses optional Extended JSON text into a document; blank text means none.
pub(crate) fn parse_document(label: &str, text: Option<&str>) -> Result<Option<Document>, String> {
    let text = match text.map(str::trim) {
        Some(text) if !text.is_empty() => text,
        _ => return Ok(None),
    };

    let json: serde_json::Value =
        serde_json::from_str(text).map_err(|error| format!("Invalid {label}: {error}"))?;

    match Bson::try_from(json).map_err(|error| format!("Invalid {label}: {error}"))? {
        Bson::Document(document) => Ok(Some(document)),
        _ => Err(format!("Invalid {label}: expected a JSON object")),
    }
}

async fn count(collection: &Collection<Document>, filter: Option<Document>) -> Option<u64> {
    // The estimate is instant but ignores filters and is not available on views.
    if filter.as_ref().map_or(true, Document::is_empty) {
        if let Ok(total) = collection.estimated_document_count().await {
            return Some(total);
        }
    }

    let mut options = CountOptions::default();
    options.max_time = Some(COUNT_TIMEOUT);

    collection.count_documents(filter.unwrap_or_default()).with_options(options).await.ok()
}

async fn find_page(
    collection: &Collection<Document>,
    filter: Option<Document>,
    sort: Option<Document>,
    skip: u64,
    limit: i64,
) -> Result<DocumentPage, String> {
    let mut options = FindOptions::default();
    options.sort = sort;
    options.skip = Some(skip);
    options.limit = Some(limit.clamp(1, MAX_PAGE_SIZE));
    options.max_time = Some(FIND_TIMEOUT);

    let mut cursor = collection
        .find(filter.clone().unwrap_or_default()).with_options(options)
        .await
        .map_err(|error| server_errors::describe("query documents", &error))?;

    let mut documents = Vec::new();

    while cursor.advance().await.map_err(|error| server_errors::describe("read documents", &error))? {
        let document = cursor
            .deserialize_current()
            .map_err(|error| server_errors::describe("deserialize document", &error))?;

        documents.push(Bson::Document(document).into_canonical_extjson());
    }

    let total = count(collection, filter).await;

    Ok(DocumentPage { documents, total })
}

#[tauri::command]
pub async fn find_documents(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    sort: Option<String>,
    skip: u64,
    limit: i64,
) -> Result<DocumentPage, String> {
    let filter = parse_document("filter", filter.as_deref())?;
    let sort = parse_document("sort", sort.as_deref())?;

    let collection = client_for(&state, &connection_id)?
        .database(&database_name)
        .collection::<Document>(&collection_name);

    find_page(&collection, filter, sort, skip, limit).await
}

fn parse_value(label: &str, text: &str) -> Result<Bson, String> {
    let json: serde_json::Value =
        serde_json::from_str(text).map_err(|error| format!("Invalid {label}: {error}"))?;

    Bson::try_from(json).map_err(|error| format!("Invalid {label}: {error}"))
}

fn validate_field_path(path: &str) -> Result<(), String> {
    if path == "_id" || path.starts_with("_id.") {
        return Err("The _id of a document cannot be changed".to_string());
    }

    if path.is_empty() || path.split('.').any(|segment| segment.is_empty() || segment.starts_with('$')) {
        return Err(format!("Invalid field path: {path}"));
    }

    Ok(())
}

// The filter also requires the value the user saw, so a change made elsewhere in the meantime
// is reported instead of being silently overwritten.
fn build_field_update(id: Bson, path: &str, expected: Bson, value: Bson) -> Result<(Document, Document), String> {
    validate_field_path(path)?;

    let mut filter = Document::new();
    filter.insert("_id", id);
    filter.insert(path, doc! { "$eq": expected });

    let mut fields = Document::new();
    fields.insert(path, value);

    Ok((filter, doc! { "$set": fields }))
}

fn build_field_removal(id: Bson, path: &str, expected: Bson) -> Result<(Document, Document), String> {
    validate_field_path(path)?;

    let mut filter = Document::new();
    filter.insert("_id", id);
    filter.insert(path, doc! { "$eq": expected });

    let mut fields = Document::new();
    fields.insert(path, "");

    Ok((filter, doc! { "$unset": fields }))
}

// Only matches while the field is absent, so an existing value is never replaced by an "add".
fn build_field_addition(id: Bson, path: &str, value: Bson) -> Result<(Document, Document), String> {
    validate_field_path(path)?;

    let mut filter = Document::new();
    filter.insert("_id", id);
    filter.insert(path, doc! { "$exists": false });

    let mut fields = Document::new();
    fields.insert(path, value);

    Ok((filter, doc! { "$set": fields }))
}

// Renames the field at `path` to `name`, in the same object and at the same place among its fields
// (an update with $rename would move it last). Only matches while the field still holds `expected`,
// its object really is an object (not an array, whose elements this would flatten) and no field
// there has the new name yet. Returns the filter, the update and the field's new path.
fn build_field_rename(id: Bson, path: &str, name: &str, expected: Bson) -> Result<(Document, Vec<Document>, String), String> {
    validate_field_path(path)?;

    if name.is_empty() || name.contains('.') || name.starts_with('$') {
        return Err(format!("Invalid field name: {name}"));
    }

    let (parent, old_name) = match path.rsplit_once('.') {
        Some((parent, old_name)) => (Some(parent), old_name),
        None => (None, path),
    };
    let to = parent.map_or_else(|| name.to_string(), |parent| format!("{parent}.{name}"));

    if to == path {
        return Err("The field already has this name".to_string());
    }

    let mut filter = Document::new();
    filter.insert("_id", id);
    filter.insert(path, doc! { "$eq": expected });
    filter.insert(&to, doc! { "$exists": false });

    let object = parent.map_or_else(|| "$$ROOT".to_string(), |parent| format!("${parent}"));
    if parent.is_some() {
        filter.insert("$expr", doc! { "$eq": [{ "$type": &object }, "object"] });
    }

    let renamed = doc! {
        "$arrayToObject": {
            "$map": {
                "input": { "$objectToArray": &object },
                "in": {
                    "k": { "$cond": [{ "$eq": ["$$this.k", { "$literal": old_name }] }, { "$literal": name }, "$$this.k"] },
                    "v": "$$this.v",
                },
            },
        },
    };

    let update = match parent {
        Some(parent) => doc! { "$set": { parent: renamed } },
        None => doc! { "$replaceWith": renamed },
    };

    Ok((filter, vec![update], to))
}

// Puts the generated _id first, where a document read back from the server would have it.
fn with_id(document: Document, inserted_id: Bson) -> Document {
    if document.contains_key("_id") {
        return document;
    }

    let mut complete = doc! { "_id": inserted_id };
    complete.extend(document);
    complete
}

fn collection_for(
    state: &State<AppState>,
    connection_id: &str,
    database_name: &str,
    collection_name: &str,
) -> Result<Collection<Document>, String> {
    Ok(client_for(state, connection_id)?
        .database(database_name)
        .collection::<Document>(collection_name))
}

// What an update sets: a refusal over a duplicate key then says which document already has the value.
struct Target<'a> {
    action: &'a str,
    id: &'a Bson,
    path: &'a str,
    // Null for a field being removed, which is what a unique index then holds for it.
    value: Bson,
}

// The error of a write that `would_be` describes, in plain words and with the duplicate it ran into, if any.
async fn explain_write(collection: &Collection<Document>, error: &mongodb::error::Error, action: &str, would_be: Option<Document>) -> String {
    let duplicate = match would_be {
        Some(would_be) => server_errors::duplicate_of(collection, error, &would_be).await,
        None => None,
    };

    server_errors::with_duplicate(server_errors::describe(action, error), duplicate)
}

// Applies an update to the one document the filter still matches and returns it as it is afterwards.
async fn update_one(
    collection: &Collection<Document>,
    (filter, update): (Document, impl Into<UpdateModifications>),
    unmatched: &str,
    target: Target<'_>,
) -> Result<serde_json::Value, String> {
    let mut options = FindOneAndUpdateOptions::default();
    options.return_document = Some(ReturnDocument::After);

    let updated = match collection.find_one_and_update(filter, update).with_options(options).await {
        Ok(updated) => updated.ok_or_else(|| unmatched.to_string())?,
        Err(error) => {
            // The document as the update would have left it, to find what it would have duplicated.
            let would_be = collection
                .find_one(doc! { "_id": target.id.clone() })
                .await
                .ok()
                .flatten()
                .and_then(|current| server_errors::with_value_at(current, target.path, target.value));

            return Err(explain_write(collection, &error, target.action, would_be).await);
        }
    };

    Ok(Bson::Document(updated).into_canonical_extjson())
}

const VALUE_CHANGED: &str =
    "This value was changed or the document was deleted since it was loaded. Refresh and try again.";

// Extended JSON text as it is kept in the change history.
fn json_of(text: &str) -> Option<serde_json::Value> {
    serde_json::from_str(text).ok()
}

// What a command did, for the change history. Failing to keep it doesn't undo the change.
struct Recorded<'a> {
    change_id: Option<String>,
    connection_id: &'a str,
    database: &'a str,
    collection: &'a str,
    document_id: serde_json::Value,
    kind: ChangeKind,
    path: Option<&'a str>,
    to: Option<&'a str>,
    before: Option<serde_json::Value>,
    after: Option<serde_json::Value>,
}

fn record<R: Runtime>(app: &AppHandle<R>, state: &State<AppState>, recorded: Recorded) {
    let change = Change {
        id: recorded.change_id.unwrap_or_else(history::new_id),
        at: history::now(),
        connection_id: recorded.connection_id.to_string(),
        database: recorded.database.to_string(),
        collection: recorded.collection.to_string(),
        document_id: recorded.document_id,
        kind: recorded.kind,
        path: recorded.path.map(str::to_string),
        to: recorded.to.map(str::to_string),
        before: recorded.before,
        after: recorded.after,
        undone_at: None,
        note: None,
    };

    let _ = history::record(app, state, change);
}

#[tauri::command]
pub async fn update_field<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    id: String,
    path: String,
    expected: String,
    value: String,
    // Chosen by the caller, so that it can undo this change; one is made up when absent.
    change_id: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let document_id = parse_value("document id", &id)?;
    let new_value = parse_value("value", &value)?;
    let change = build_field_update(document_id.clone(), &path, parse_value("current value", &expected)?, new_value.clone())?;

    let collection = collection_for(&state, &connection_id, &database_name, &collection_name)?;
    let target = Target { action: "save the value", id: &document_id, path: &path, value: new_value };
    let updated = update_one(&collection, change, VALUE_CHANGED, target).await?;

    record(
        &app,
        &state,
        Recorded {
            change_id,
            connection_id: &connection_id,
            database: &database_name,
            collection: &collection_name,
            document_id: json_of(&id).unwrap_or_default(),
            kind: ChangeKind::SetValue,
            path: Some(&path),
            to: None,
            before: json_of(&expected),
            after: json_of(&value),
        },
    );

    Ok(updated)
}

#[tauri::command]
pub async fn remove_field<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    id: String,
    path: String,
    expected: String,
    change_id: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let document_id = parse_value("document id", &id)?;
    let change = build_field_removal(document_id.clone(), &path, parse_value("current value", &expected)?)?;

    let collection = collection_for(&state, &connection_id, &database_name, &collection_name)?;
    let target = Target { action: "remove the field", id: &document_id, path: &path, value: Bson::Null };
    let updated = update_one(&collection, change, VALUE_CHANGED, target).await?;

    record(
        &app,
        &state,
        Recorded {
            change_id,
            connection_id: &connection_id,
            database: &database_name,
            collection: &collection_name,
            document_id: json_of(&id).unwrap_or_default(),
            kind: ChangeKind::RemoveField,
            path: Some(&path),
            to: None,
            before: json_of(&expected),
            after: None,
        },
    );

    Ok(updated)
}

const RENAME_REFUSED: &str = "The field was changed or the document was deleted since it was loaded, or a field \
     with the new name is already there. Refresh and try again.";

#[tauri::command]
pub async fn rename_field<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    id: String,
    path: String,
    name: String,
    expected: String,
    change_id: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let document_id = parse_value("document id", &id)?;
    let value = parse_value("current value", &expected)?;
    let (filter, update, to) = build_field_rename(document_id.clone(), &path, name.trim(), value.clone())?;

    let collection = collection_for(&state, &connection_id, &database_name, &collection_name)?;
    let target = Target { action: "rename the field", id: &document_id, path: &to, value };
    let updated = update_one(&collection, (filter, update), RENAME_REFUSED, target).await?;

    record(
        &app,
        &state,
        Recorded {
            change_id,
            connection_id: &connection_id,
            database: &database_name,
            collection: &collection_name,
            document_id: json_of(&id).unwrap_or_default(),
            kind: ChangeKind::RenameField,
            path: Some(&path),
            to: Some(&to),
            before: json_of(&expected),
            after: json_of(&expected),
        },
    );

    Ok(updated)
}

const FIELD_PRESENT: &str =
    "The document already has this field, or was deleted since it was loaded. Refresh and try again.";

#[tauri::command]
pub async fn add_field<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    id: String,
    path: String,
    value: String,
    change_id: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let document_id = parse_value("document id", &id)?;
    let new_value = parse_value("value", &value)?;
    let change = build_field_addition(document_id.clone(), &path, new_value.clone())?;

    let collection = collection_for(&state, &connection_id, &database_name, &collection_name)?;
    let target = Target { action: "add the field", id: &document_id, path: &path, value: new_value };
    let updated = update_one(&collection, change, FIELD_PRESENT, target).await?;

    record(
        &app,
        &state,
        Recorded {
            change_id,
            connection_id: &connection_id,
            database: &database_name,
            collection: &collection_name,
            document_id: json_of(&id).unwrap_or_default(),
            kind: ChangeKind::AddField,
            path: Some(&path),
            to: None,
            before: None,
            after: json_of(&value),
        },
    );

    Ok(updated)
}

// Builds the filter and the replacement for swapping a whole document for an edited version of it.
// The filter requires every top-level field to still hold what the user saw when they started editing.
fn build_replacement(expected: Document, mut replacement: Document) -> Result<(Document, Document), String> {
    let id = expected
        .get("_id")
        .cloned()
        .ok_or_else(|| "The document has no _id to find it by".to_string())?;

    match replacement.get("_id") {
        Some(other) if *other != id => return Err("The _id of a document cannot be changed".to_string()),
        Some(_) => {}
        None => replacement = with_id(replacement, id.clone()),
    }

    let mut filter = doc! { "_id": id };

    for (field, value) in expected.iter().filter(|(field, _)| field.as_str() != "_id") {
        // A name with a dot or a leading "$" can't be addressed in a filter; such a field goes unchecked.
        if !field.contains('.') && !field.starts_with('$') {
            filter.insert(field, doc! { "$eq": value.clone() });
        }
    }

    Ok((filter, replacement))
}

// A field name an aggregation expression can refer to as "$name".
fn plain_name(name: &str) -> bool {
    !name.contains('.') && !name.starts_with('$')
}

// Saves the changes made to a document in one go: the fields whose value differs between `expected`
// (the document as it was read) and `edited` are written, provided each still holds what was read;
// the other fields keep whatever they hold now, so a change made elsewhere to them is not undone, and
// fields added elsewhere in the meantime are kept at the end. The fields come out in the edited order,
// so a renamed field keeps its place. Returns the filter and the update pipeline.
fn build_document_update(expected: &Document, edited: &Document) -> Result<(Document, Vec<Document>), String> {
    let id = expected.get("_id").cloned().ok_or_else(|| "The document has no _id to find it by".to_string())?;

    if edited.get("_id").is_some_and(|other| *other != id) {
        return Err("The _id of a document cannot be changed".to_string());
    }

    let mut filter = doc! { "_id": id };
    let mut entries = vec![Bson::Document(doc! { "k": "_id", "v": "$_id" })];
    let mut changed = false;

    for (name, before) in expected.iter().filter(|(name, _)| name.as_str() != "_id") {
        if edited.contains_key(name) || !plain_name(name) {
            continue;
        }
        // Removed: only while it still holds what was read.
        filter.insert(name, doc! { "$eq": before.clone() });
        changed = true;
    }

    for (name, value) in edited.iter().filter(|(name, _)| name.as_str() != "_id") {
        if name.is_empty() || name.starts_with('$') {
            return Err(format!("Invalid field name: {name}"));
        }

        let entry = if expected.get(name) == Some(value) {
            // Untouched: whatever it holds now, still there.
            if plain_name(name) {
                filter.insert(name, doc! { "$exists": true });
                doc! { "k": { "$literal": name }, "v": format!("${name}") }
            } else {
                doc! { "k": { "$literal": name }, "v": { "$getField": { "field": { "$literal": name }, "input": "$$ROOT" } } }
            }
        } else {
            if plain_name(name) {
                match expected.get(name) {
                    Some(before) => filter.insert(name, doc! { "$eq": before.clone() }),
                    None => filter.insert(name, doc! { "$exists": false }),
                };
            }
            changed = true;
            doc! { "k": { "$literal": name }, "v": { "$literal": value.clone() } }
        };

        entries.push(Bson::Document(entry));
    }

    if !changed {
        return Err("Nothing was changed".to_string());
    }

    let known: Vec<Bson> = expected.keys().chain(edited.keys()).map(|name| Bson::String(name.clone())).collect();
    let others = doc! {
        "$filter": {
            "input": { "$objectToArray": "$$ROOT" },
            "cond": { "$not": [{ "$in": ["$$this.k", { "$literal": known }] }] },
        }
    };
    let update = doc! { "$replaceWith": { "$arrayToObject": { "$concatArrays": [entries, others] } } };

    Ok((filter, vec![update]))
}

pub(crate) const FIELDS_CHANGED: &str =
    "Some of the fields you changed were changed elsewhere, or the document was deleted, since it was loaded.";

// Saves the changes made to a document's fields; see `build_document_update`.
#[tauri::command]
pub async fn update_document<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    expected: String,
    edited: String,
    change_id: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let missing = |label: &str| format!("Invalid {label}: it is empty");
    let expected_document =
        parse_document("current document", Some(&expected))?.ok_or_else(|| missing("current document"))?;
    let edited_document = parse_document("document", Some(&edited))?.ok_or_else(|| missing("document"))?;
    let (filter, update) = build_document_update(&expected_document, &edited_document)?;

    let collection = collection_for(&state, &connection_id, &database_name, &collection_name)?;
    let id = expected_document.get("_id").cloned().unwrap_or(Bson::Null);
    let mut options = FindOneAndUpdateOptions::default();
    // The document as it was just before, for the history: fields changed elsewhere included, so that an
    // undo puts back only what this edit changed.
    options.return_document = Some(ReturnDocument::Before);

    let previous = match collection.find_one_and_update(filter, update).with_options(options).await {
        Ok(previous) => previous.ok_or_else(|| FIELDS_CHANGED.to_string())?,
        Err(error) => {
            let mut would_be = edited_document.clone();
            if let Some(id) = expected_document.get("_id") {
                would_be.insert("_id", id.clone());
            }
            return Err(explain_write(&collection, &error, "save the document", Some(would_be)).await);
        }
    };
    let updated = collection
        .find_one(doc! { "_id": id })
        .await
        .map_err(|error| server_errors::describe("read the saved document", &error))?
        .ok_or_else(|| "The document was deleted right after it was saved".to_string())?;
    let after = Bson::Document(updated).into_canonical_extjson();

    record(
        &app,
        &state,
        Recorded {
            change_id,
            connection_id: &connection_id,
            database: &database_name,
            collection: &collection_name,
            document_id: json_of(&expected).and_then(|document| document.get("_id").cloned()).unwrap_or_default(),
            kind: ChangeKind::ReplaceDocument,
            path: None,
            to: None,
            before: Some(Bson::Document(previous).into_canonical_extjson()),
            after: Some(after.clone()),
        },
    );

    Ok(after)
}

// Replaces a document with an edited version, provided it has not changed since `expected` was read.
#[tauri::command]
pub async fn replace_document<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    expected: String,
    replacement: String,
    change_id: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let before = json_of(&expected);

    let missing = |label: &str| format!("Invalid {label}: it is empty");

    let expected = parse_document("current document", Some(&expected))?.ok_or_else(|| missing("current document"))?;
    let replacement = parse_document("document", Some(&replacement))?.ok_or_else(|| missing("document"))?;
    let (filter, replacement) = build_replacement(expected, replacement)?;

    let mut options = FindOneAndReplaceOptions::default();
    options.return_document = Some(ReturnDocument::After);

    let collection = collection_for(&state, &connection_id, &database_name, &collection_name)?;
    let updated = match collection.find_one_and_replace(filter, replacement.clone()).with_options(options).await {
        Ok(updated) => updated.ok_or_else(|| {
            "This document was changed or deleted since it was loaded. Refresh and try again.".to_string()
        })?,
        Err(error) => return Err(explain_write(&collection, &error, "save the document", Some(replacement)).await),
    };

    let updated = Bson::Document(updated).into_canonical_extjson();

    record(
        &app,
        &state,
        Recorded {
            change_id,
            connection_id: &connection_id,
            database: &database_name,
            collection: &collection_name,
            document_id: updated["_id"].clone(),
            kind: ChangeKind::ReplaceDocument,
            path: None,
            to: None,
            before,
            after: Some(updated.clone()),
        },
    );

    Ok(updated)
}

// Documents picked at random, for learning which fields a collection has beyond its first page.
#[tauri::command]
pub async fn sample_documents(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    size: i64,
) -> Result<Vec<serde_json::Value>, String> {
    let mut cursor = collection_for(&state, &connection_id, &database_name, &collection_name)?
        .aggregate([doc! { "$sample": { "size": size.clamp(1, MAX_SAMPLE_SIZE) } }])
        .max_time(FIND_TIMEOUT)
        .await
        .map_err(|error| server_errors::describe("sample documents", &error))?;

    let mut documents = Vec::new();

    while cursor.advance().await.map_err(|error| server_errors::describe("read documents", &error))? {
        let document = cursor
            .deserialize_current()
            .map_err(|error| server_errors::describe("deserialize document", &error))?;

        documents.push(Bson::Document(document).into_canonical_extjson());
    }

    Ok(documents)
}

#[tauri::command]
pub async fn insert_document<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    document: String,
    change_id: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let document = parse_document("document", Some(&document))?
        .ok_or_else(|| "Invalid document: it is empty".to_string())?;

    let collection = collection_for(&state, &connection_id, &database_name, &collection_name)?;
    let result = match collection.insert_one(&document).await {
        Ok(result) => result,
        Err(error) => return Err(explain_write(&collection, &error, "insert the document", Some(document)).await),
    };

    let inserted = Bson::Document(with_id(document, result.inserted_id)).into_canonical_extjson();

    record(
        &app,
        &state,
        Recorded {
            change_id,
            connection_id: &connection_id,
            database: &database_name,
            collection: &collection_name,
            document_id: inserted["_id"].clone(),
            kind: ChangeKind::InsertDocument,
            path: None,
            to: None,
            before: None,
            after: Some(inserted.clone()),
        },
    );

    Ok(inserted)
}

#[tauri::command]
pub async fn delete_document<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    id: String,
    change_id: Option<String>,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let filter = doc! { "_id": parse_value("document id", &id)? };

    let collection = collection_for(&state, &connection_id, &database_name, &collection_name)?;
    // The document as it was, so that the deletion can be undone.
    let deleted = collection
        .find_one_and_delete(filter)
        .await
        .map_err(|error| server_errors::describe("delete document", &error))?
        .ok_or_else(|| "This document was already deleted.".to_string())?;

    record(
        &app,
        &state,
        Recorded {
            change_id,
            connection_id: &connection_id,
            database: &database_name,
            collection: &collection_name,
            document_id: json_of(&id).unwrap_or_default(),
            kind: ChangeKind::DeleteDocument,
            path: None,
            to: None,
            before: Some(Bson::Document(deleted).into_canonical_extjson()),
            after: None,
        },
    );

    Ok(())
}

// Matches the document only while it is exactly `document`, every field compared, added ones included.
fn exactly(document: Document) -> Result<Document, String> {
    let id = document.get("_id").cloned().ok_or_else(|| "The history has no _id for this document".to_string())?;
    Ok(doc! { "_id": id, "$expr": { "$eq": ["$$ROOT", { "$literal": document }] } })
}

pub(crate) const CHANGED_SINCE: &str =
    "This was changed again after this change. Undo the later changes first, or edit it by hand.";

// Puts back what `change` replaced, with the same care as a change made by hand: only if what the
// change left is still there untouched.
// Returns a note when only part of it could be put back.
pub(crate) async fn reverse(state: &State<'_, AppState>, change: &Change) -> Result<Option<String>, String> {
    let collection = collection_for(state, &change.connection_id, &change.database, &change.collection)?;

    if change.kind == ChangeKind::BulkChange {
        return crate::bulk::reverse(&collection, change).await;
    }

    let id = parse_value("document id", &change.document_id.to_string())?;
    let path = change.path.as_deref().unwrap_or_default();

    let value = |label: &str, value: &Option<serde_json::Value>| -> Result<Bson, String> {
        let value = value.as_ref().ok_or_else(|| format!("The history has no {label} for this change"))?;
        parse_value(label, &value.to_string())
    };
    let document = |label: &str, json: &Option<serde_json::Value>| -> Result<Document, String> {
        match value(label, json)? {
            Bson::Document(document) => Ok(document),
            _ => Err(format!("The history has no {label} for this change")),
        }
    };

    match change.kind {
        // Handled above, before reading a document id it doesn't have.
        ChangeKind::BulkChange => {}
        ChangeKind::SetValue => {
            let before = value("value before", &change.before)?;
            let update = build_field_update(id.clone(), path, value("value after", &change.after)?, before.clone())?;
            update_one(&collection, update, CHANGED_SINCE, Target { action: "undo", id: &id, path, value: before }).await?;
        }
        ChangeKind::RemoveField => {
            let before = value("value before", &change.before)?;
            let addition = build_field_addition(id.clone(), path, before.clone())?;
            update_one(&collection, addition, CHANGED_SINCE, Target { action: "undo", id: &id, path, value: before }).await?;
        }
        ChangeKind::AddField => {
            let removal = build_field_removal(id.clone(), path, value("value after", &change.after)?)?;
            update_one(&collection, removal, CHANGED_SINCE, Target { action: "undo", id: &id, path, value: Bson::Null }).await?;
        }
        ChangeKind::RenameField => {
            let to = change.to.as_deref().ok_or_else(|| "The history has no new name for this change".to_string())?;
            let old_name = path.rsplit('.').next().unwrap_or(path);
            let value = value("value", &change.after)?;
            let (filter, update, _) = build_field_rename(id.clone(), to, old_name, value.clone())?;
            update_one(&collection, (filter, update), CHANGED_SINCE, Target { action: "undo", id: &id, path, value }).await?;
        }
        ChangeKind::ReplaceDocument => {
            let after = document("document after", &change.after)?;
            let (_, replacement) = build_replacement(after.clone(), document("document before", &change.before)?)?;

            match collection.find_one_and_replace(exactly(after)?, replacement.clone()).await {
                Ok(replaced) => replaced.ok_or_else(|| CHANGED_SINCE.to_string()).map(drop)?,
                Err(error) => return Err(explain_write(&collection, &error, "undo", Some(replacement)).await),
            }
        }
        ChangeKind::InsertDocument => {
            // Deleted only while it is still the document that was inserted.
            let filter = exactly(document("document after", &change.after)?)?;
            let result = collection.delete_one(filter).await.map_err(|error| server_errors::describe("undo", &error))?;

            if result.deleted_count == 0 {
                return Err(CHANGED_SINCE.to_string());
            }
        }
        ChangeKind::DeleteDocument => {
            let before = document("document before", &change.before)?;

            if let Err(error) = collection.insert_one(&before).await {
                return Err(explain_write(&collection, &error, "put the deleted document back", Some(before)).await);
            }
        }
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::{oid::ObjectId, DateTime};

    #[test]
    fn a_document_update_checks_only_the_changed_fields() {
        let expected = doc! { "_id": 1, "name": "Ada", "age": 36, "city": "Rome" };
        let edited = doc! { "_id": 1, "fullName": "Ada", "age": 37, "city": "Rome" };
        let (filter, update) = build_document_update(&expected, &edited).unwrap();

        assert_eq!(
            filter,
            doc! {
                "_id": 1,
                "name": { "$eq": "Ada" },
                "fullName": { "$exists": false },
                "age": { "$eq": 36 },
                "city": { "$exists": true },
            }
        );
        assert_eq!(update.len(), 1);
        assert!(build_document_update(&expected, &expected).unwrap_err().contains("Nothing"));
        assert!(build_document_update(&expected, &doc! { "_id": 2 }).unwrap_err().contains("_id"));
    }

    #[test]
    fn a_rename_names_the_new_path_and_refuses_bad_names() {
        let (filter, _, to) = build_field_rename(Bson::Int32(1), "customer.mail", "email", Bson::from("a@b.c")).unwrap();
        assert_eq!(to, "customer.email");
        assert_eq!(filter.get_document("customer.email").unwrap(), &doc! { "$exists": false });
        assert!(filter.contains_key("$expr"));

        let (filter, update, to) = build_field_rename(Bson::Int32(1), "name", "fullName", Bson::from("Ada")).unwrap();
        assert_eq!(to, "fullName");
        assert!(!filter.contains_key("$expr"));
        assert!(update[0].contains_key("$replaceWith"));

        for name in ["", "a.b", "$set"] {
            assert!(build_field_rename(Bson::Int32(1), "name", name, Bson::Null).is_err(), "{name}");
        }
        assert!(build_field_rename(Bson::Int32(1), "name", "name", Bson::Null).is_err());
        assert!(build_field_rename(Bson::Int32(1), "_id", "id", Bson::Null).is_err());
    }

    #[test]
    fn blank_input_means_no_document() {
        assert_eq!(parse_document("filter", None).unwrap(), None);
        assert_eq!(parse_document("filter", Some("   ")).unwrap(), None);
    }

    #[test]
    fn extended_json_filter_keeps_bson_types() {
        let filter = parse_document(
            "filter",
            Some(r#"{ "_id": { "$oid": "507f1f77bcf86cd799439011" }, "qty": { "$gt": { "$numberLong": "5" } } }"#),
        )
        .unwrap()
        .unwrap();

        assert_eq!(
            filter,
            doc! {
                "_id": ObjectId::parse_str("507f1f77bcf86cd799439011").unwrap(),
                "qty": { "$gt": 5_i64 },
            }
        );
    }

    #[test]
    fn query_operators_stay_plain_documents() {
        // Shape produced by the visual filter: $regex/$options must not be read as a BSON regex value.
        let filter = parse_document(
            "filter",
            Some(r#"{ "$and": [ { "name": { "$regex": "^ad", "$options": "i" } }, { "coupon": { "$exists": false } } ] }"#),
        )
        .unwrap()
        .unwrap();

        assert_eq!(
            filter,
            doc! { "$and": [ { "name": { "$regex": "^ad", "$options": "i" } }, { "coupon": { "$exists": false } } ] }
        );
    }

    #[test]
    fn field_update_targets_one_value_and_checks_the_old_one() {
        let id = parse_value("document id", r#"{ "$oid": "507f1f77bcf86cd799439011" }"#).unwrap();
        let expected = parse_value("current value", r#"{ "$numberInt": "2" }"#).unwrap();
        let value = parse_value("value", r#"{ "$numberLong": "3" }"#).unwrap();

        let (filter, update) = build_field_update(id, "items.0.qty", expected, value).unwrap();

        assert_eq!(
            filter,
            doc! {
                "_id": ObjectId::parse_str("507f1f77bcf86cd799439011").unwrap(),
                "items.0.qty": { "$eq": 2_i32 },
            }
        );
        assert_eq!(update, doc! { "$set": { "items.0.qty": 3_i64 } });
    }

    #[test]
    fn field_removal_checks_the_value_being_removed() {
        let (filter, update) =
            build_field_removal(Bson::Int32(7), "customer.note", Bson::String("old".into())).unwrap();

        assert_eq!(filter, doc! { "_id": 7_i32, "customer.note": { "$eq": "old" } });
        assert_eq!(update, doc! { "$unset": { "customer.note": "" } });
        assert!(build_field_removal(Bson::Int32(7), "_id", Bson::Null).is_err());
    }

    #[test]
    fn field_addition_only_matches_while_the_field_is_absent() {
        let (filter, update) = build_field_addition(Bson::Int32(7), "tags", Bson::Boolean(true)).unwrap();

        assert_eq!(filter, doc! { "_id": 7_i32, "tags": { "$exists": false } });
        assert_eq!(update, doc! { "$set": { "tags": true } });
        assert!(build_field_addition(Bson::Int32(7), "$where", Bson::Null).is_err());
    }

    #[test]
    fn inserted_documents_get_their_generated_id_first() {
        let id = ObjectId::parse_str("507f1f77bcf86cd799439011").unwrap();

        let generated = with_id(doc! { "name": "Ada", "age": 36_i32 }, Bson::ObjectId(id));
        assert_eq!(generated.keys().collect::<Vec<_>>(), ["_id", "name", "age"]);

        let provided = with_id(doc! { "name": "Ada", "_id": 5_i32 }, Bson::ObjectId(id));
        assert_eq!(provided, doc! { "name": "Ada", "_id": 5_i32 });
    }

    #[test]
    fn new_documents_accept_relaxed_and_canonical_values() {
        let document = parse_document(
            "document",
            Some(r#"{ "name": "Ada", "qty": 2, "big": { "$numberLong": "5" }, "at": { "$date": "2026-01-31T10:00:00Z" } }"#),
        )
        .unwrap()
        .unwrap();

        assert_eq!(
            document,
            doc! {
                "name": "Ada",
                "qty": 2_i32,
                "big": 5_i64,
                "at": DateTime::parse_rfc3339_str("2026-01-31T10:00:00Z").unwrap(),
            }
        );
    }

    #[test]
    fn a_replacement_checks_every_field_the_user_saw() {
        let expected = doc! { "_id": 7_i32, "name": "Ada", "tags": ["a"], "address": { "city": "Torino" } };
        let edited = doc! { "_id": 7_i32, "name": "Ada Lovelace", "tags": ["a", "b"] };

        let (filter, replacement) = build_replacement(expected, edited.clone()).unwrap();

        assert_eq!(
            filter,
            doc! {
                "_id": 7_i32,
                "name": { "$eq": "Ada" },
                "tags": { "$eq": ["a"] },
                "address": { "$eq": { "city": "Torino" } },
            }
        );
        assert_eq!(replacement, edited);
    }

    #[test]
    fn a_replacement_keeps_the_id() {
        let expected = doc! { "_id": 7_i32, "name": "Ada" };

        let (_, without_id) = build_replacement(expected.clone(), doc! { "name": "Grace" }).unwrap();
        assert_eq!(without_id, doc! { "_id": 7_i32, "name": "Grace" });

        assert!(build_replacement(expected.clone(), doc! { "_id": 8_i32, "name": "Grace" }).is_err());
        assert!(build_replacement(doc! { "name": "Ada" }, doc! { "name": "Grace" }).is_err());
    }

    #[test]
    fn fields_that_a_filter_cannot_address_go_unchecked() {
        let expected = doc! { "_id": 7_i32, "a.b": 1_i32, "$odd": 2_i32, "plain": 3_i32 };

        let (filter, _) = build_replacement(expected, doc! { "plain": 4_i32 }).unwrap();

        assert_eq!(filter, doc! { "_id": 7_i32, "plain": { "$eq": 3_i32 } });
    }

    #[test]
    fn field_update_rejects_unsafe_paths() {
        for path in ["_id", "_id.part", "", "a..b", "$set", "a.$[]"] {
            assert!(
                build_field_update(Bson::Int32(1), path, Bson::Null, Bson::Null).is_err(),
                "path {path:?} should be rejected"
            );
        }
    }

    #[test]
    fn sort_keeps_field_order() {
        let sort = parse_document("sort", Some(r#"{ "z": 1, "a": -1, "m": 1 }"#)).unwrap().unwrap();
        assert_eq!(sort.keys().collect::<Vec<_>>(), ["z", "a", "m"]);
    }

    #[test]
    fn invalid_input_is_rejected_with_its_label() {
        assert!(parse_document("filter", Some("{ status: 1 }")).unwrap_err().starts_with("Invalid filter"));
        assert!(parse_document("sort", Some("[1, 2]")).unwrap_err().starts_with("Invalid sort"));
    }

    #[test]
    fn documents_serialize_as_ordered_canonical_extended_json() {
        let document = doc! {
            "_id": ObjectId::parse_str("507f1f77bcf86cd799439011").unwrap(),
            "zeta": 1_i32,
            "alpha": 9_007_199_254_740_993_i64,
            "price": 1.5,
            "at": DateTime::from_millis(0),
        };

        let json = serde_json::to_string(&Bson::Document(document).into_canonical_extjson()).unwrap();

        assert_eq!(
            json,
            concat!(
                r#"{"_id":{"$oid":"507f1f77bcf86cd799439011"},"#,
                r#""zeta":{"$numberInt":"1"},"#,
                r#""alpha":{"$numberLong":"9007199254740993"},"#,
                r#""price":{"$numberDouble":"1.5"},"#,
                r#""at":{"$date":{"$numberLong":"0"}}}"#,
            )
        );
    }
}
