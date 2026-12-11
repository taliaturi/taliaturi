use std::sync::atomic::{AtomicBool, Ordering};

use mongodb::{
    bson::{doc, Bson, Document},
    error::{Error, ErrorKind},
    Client, Collection, Database,
};
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, State};

use crate::{
    cancellation,
    clone::{first_batch, index_spec_for_clone, validate_database_name},
    client_for,
    documents::parse_document,
    server_errors, AppState,
};

// Documents written per request, and the most bytes a request may carry: well below the 16 MB a
// command may be, as a replacing write sends the documents inside the command itself.
const BATCH_SIZE: usize = 1000;
const BATCH_BYTES: usize = 8 * 1024 * 1024;
const DUPLICATE_KEY: i32 = 11000;

// What to do with a document whose _id is already in the target collection.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OnConflict {
    // Leave the target's document as it is.
    Skip,
    // Put the copied document in its place.
    Replace,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyProgress {
    // Documents handled so far, whatever happened to them.
    done: u64,
    total: u64,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopySummary {
    inserted: u64,
    replaced: u64,
    // Documents left out because their _id, or a value of a unique index, was already there.
    skipped: u64,
    // Documents the target refused for another reason, such as its validation rules.
    failed: u64,
    // Why the first of them was refused.
    first_failure: Option<String>,
    // True when the target collection didn't exist and was created with the source's options.
    created: bool,
    indexes: usize,
    // Why the indexes couldn't be copied; the documents are copied all the same.
    index_failure: Option<String>,
    // True when the copy was stopped on request.
    cancelled: bool,
}

pub(crate) fn validate_collection_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Enter the name of the target collection".to_string());
    }

    if name.contains('$') || name.contains('\0') {
        return Err("A collection name can't contain \"$\"".to_string());
    }

    if name.starts_with("system.") {
        return Err("Collections whose name starts with \"system.\" belong to MongoDB".to_string());
    }

    Ok(())
}

// The listCollections entry of one collection, if it exists.
async fn collection_spec(database: &Database, name: &str) -> Result<Option<Document>, String> {
    let reply = database
        .run_command(doc! { "listCollections": 1, "filter": { "name": name } })
        .await
        .map_err(|error| server_errors::describe("list the collections", &error))?;

    Ok(first_batch(&reply)?.iter().filter_map(Bson::as_document).next().cloned())
}

// The documents of a failed unordered insert that were refused, by kind.
fn refused(error: &Error) -> Option<(u64, u64, Option<String>)> {
    let ErrorKind::InsertMany(failure) = error.kind.as_ref() else { return None };
    if failure.write_concern_error.is_some() {
        return None;
    }

    let errors = failure.write_errors.as_deref().unwrap_or_default();
    let duplicates = errors.iter().filter(|error| error.code == DUPLICATE_KEY).count() as u64;
    let other = errors.iter().find(|error| error.code != DUPLICATE_KEY).map(|error| error.message.clone());

    Some((duplicates, errors.len() as u64 - duplicates, other))
}

struct Writer<'a> {
    database: Database,
    target: Collection<Document>,
    on_conflict: OnConflict,
    summary: &'a mut CopySummary,
}

impl Writer<'_> {
    fn failed(&mut self, count: u64, reason: Option<String>) {
        self.summary.failed += count;
        if self.summary.first_failure.is_none() {
            self.summary.first_failure = reason;
        }
    }

    async fn write(&mut self, batch: Vec<Document>) -> Result<(), String> {
        let count = batch.len() as u64;

        match self.on_conflict {
            OnConflict::Skip => match self.target.insert_many(batch).ordered(false).await {
                Ok(_) => self.summary.inserted += count,
                Err(error) => {
                    let (duplicates, others, reason) =
                        refused(&error).ok_or_else(|| server_errors::describe("write the documents", &error))?;
                    self.summary.inserted += count - duplicates - others;
                    self.summary.skipped += duplicates;
                    self.failed(others, reason);
                }
            },
            OnConflict::Replace => {
                let updates: Vec<Document> = batch
                    .into_iter()
                    .map(|document| {
                        let id = document.get("_id").cloned().unwrap_or(Bson::Null);
                        doc! { "q": { "_id": id }, "u": document, "upsert": true }
                    })
                    .collect();

                // An update command, so that a whole batch is one request; upsert inserts what is missing.
                let reply = self
                    .database
                    .run_command(doc! { "update": self.target.name(), "updates": updates, "ordered": false })
                    .await
                    .map_err(|error| server_errors::describe("write the documents", &error))?;

                let upserted = reply.get_array("upserted").map(|ids| ids.len() as u64).unwrap_or(0);
                let errors = reply.get_array("writeErrors").map(|errors| errors.to_vec()).unwrap_or_default();
                let reason = errors
                    .iter()
                    .filter_map(Bson::as_document)
                    .find_map(|error| error.get_str("errmsg").ok().map(str::to_string));

                self.summary.inserted += upserted;
                self.summary.replaced += count - upserted - errors.len() as u64;
                self.failed(errors.len() as u64, reason);
            }
        }

        Ok(())
    }
}

struct Plan<'a> {
    source: Collection<Document>,
    filter: Document,
    writer: Writer<'a>,
    cancel: &'a AtomicBool,
    on_progress: &'a Channel<CopyProgress>,
}

impl Plan<'_> {
    // Copies the matching documents; returns false when cancelled.
    async fn documents(&mut self) -> Result<bool, String> {
        let total = self
            .source
            .count_documents(self.filter.clone())
            .await
            .map_err(|error| server_errors::describe("count the documents", &error))?;
        let mut cursor = self
            .source
            .find(self.filter.clone())
            .await
            .map_err(|error| server_errors::describe("read the documents", &error))?;

        let mut done = 0;
        let mut batch = Vec::new();
        let mut bytes = 0;
        let _ = self.on_progress.send(CopyProgress { done, total });

        loop {
            let more = cursor.advance().await.map_err(|error| server_errors::describe("read the documents", &error))?;

            if more {
                bytes += cursor.current().as_bytes().len();
                batch.push(
                    cursor.deserialize_current().map_err(|error| server_errors::describe("read a document", &error))?,
                );
            }

            if batch.len() == BATCH_SIZE || bytes >= BATCH_BYTES || (!more && !batch.is_empty()) {
                if self.cancel.load(Ordering::Relaxed) {
                    return Ok(false);
                }

                done += batch.len() as u64;
                bytes = 0;
                self.writer.write(std::mem::take(&mut batch)).await?;
                // The frontend may be gone; the copy itself doesn't depend on it.
                let _ = self.on_progress.send(CopyProgress { done, total: total.max(done) });
            }

            if !more {
                return Ok(true);
            }
        }
    }
}

// Recreates the source's indexes on the target. Indexes already there are left as they are.
async fn copy_indexes(source: &Database, target: &Database, source_name: &str, target_name: &str) -> Result<usize, String> {
    let reply = source
        .run_command(doc! { "listIndexes": source_name })
        .await
        .map_err(|error| server_errors::describe("list the indexes", &error))?;

    let specs: Vec<Document> =
        first_batch(&reply)?.iter().filter_map(Bson::as_document).filter_map(index_spec_for_clone).collect();

    if specs.is_empty() {
        return Ok(0);
    }

    let count = specs.len();
    target
        .run_command(doc! { "createIndexes": target_name, "indexes": specs })
        .await
        .map_err(|error| server_errors::describe("create the indexes", &error))?;

    Ok(count)
}

pub(crate) struct Place<'a> {
    pub client: &'a Client,
    pub database: &'a str,
    pub collection: &'a str,
}

// Copies the documents of a collection matching a filter into a collection that may be on another
// deployment. A missing target collection is created with the source's options, and removed again
// if the copy fails or is cancelled; an existing one keeps what it had.
pub(crate) async fn copy(
    from: Place<'_>,
    to: Place<'_>,
    filter: Document,
    on_conflict: OnConflict,
    with_indexes: bool,
    cancel: &AtomicBool,
    on_progress: &Channel<CopyProgress>,
) -> Result<CopySummary, String> {
    validate_database_name(to.database)?;
    validate_collection_name(to.collection)?;

    let source_database = from.client.database(from.database);
    let target_database = to.client.database(to.database);

    let source_spec = collection_spec(&source_database, from.collection)
        .await?
        .ok_or_else(|| format!("{}.{} doesn't exist", from.database, from.collection))?;
    let source_is_view = source_spec.get_str("type").ok() == Some("view");

    let target_spec = collection_spec(&target_database, to.collection).await?;
    if target_spec.as_ref().is_some_and(|spec| spec.get_str("type").ok() == Some("view")) {
        return Err(format!("{}.{} is a view, which can't hold documents", to.database, to.collection));
    }

    let mut summary = CopySummary::default();

    if target_spec.is_none() {
        // A view's options describe the view, not storage; its documents go to a plain collection.
        let mut create = doc! { "create": to.collection };
        if !source_is_view {
            if let Ok(options) = source_spec.get_document("options") {
                create.extend(options.clone());
            }
        }

        target_database
            .run_command(create)
            .await
            .map_err(|error| server_errors::describe("create the target collection", &error))?;
        summary.created = true;
    }

    let target = target_database.collection::<Document>(to.collection);
    let mut plan = Plan {
        source: source_database.collection(from.collection),
        filter,
        writer: Writer { database: target_database.clone(), target: target.clone(), on_conflict, summary: &mut summary },
        cancel,
        on_progress,
    };

    let finished = plan.documents().await;

    // A collection this copy created holds only part of what was asked: remove it.
    if summary.created && !matches!(finished, Ok(true)) {
        let _ = target.drop().await;
    }

    match finished {
        Err(error) => return Err(error),
        Ok(false) => {
            summary.cancelled = true;
            return Ok(summary);
        }
        Ok(true) => {}
    }

    if with_indexes && !source_is_view {
        match copy_indexes(&source_database, &target_database, from.collection, to.collection).await {
            Ok(count) => summary.indexes = count,
            Err(error) => summary.index_failure = Some(error),
        }
    }

    Ok(summary)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn copy_documents(
    state: State<'_, AppState>,
    source_connection_id: String,
    source_database: String,
    source_collection: String,
    // Extended JSON; none copies the whole collection.
    filter: Option<String>,
    target_connection_id: String,
    target_database: String,
    target_collection: String,
    on_conflict: OnConflict,
    copy_indexes: bool,
    // Chosen by the caller, so that it can ask for this copy to be cancelled.
    operation_id: String,
    on_progress: Channel<CopyProgress>,
) -> Result<CopySummary, String> {
    crate::environments::ensure_writable(&state, &target_connection_id)?;

    let target_database = target_database.trim();
    let target_collection = target_collection.trim();

    if source_connection_id == target_connection_id
        && source_database == target_database
        && source_collection == target_collection
    {
        return Err("That is the collection the documents come from. Choose another one.".to_string());
    }

    let filter = parse_document("filter", filter.as_deref())?.unwrap_or_default();
    let source_client = client_for(&state, &source_connection_id)?;
    let target_client = client_for(&state, &target_connection_id)?;
    let cancel = cancellation::register(&state, &operation_id)?;

    let result = copy(
        Place { client: &source_client, database: &source_database, collection: &source_collection },
        Place { client: &target_client, database: target_database, collection: target_collection },
        filter,
        on_conflict,
        copy_indexes,
        &cancel,
        &on_progress,
    )
    .await;

    cancellation::unregister(&state, &operation_id);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collection_names_are_checked() {
        assert!(validate_collection_name("orders").is_ok());
        assert!(validate_collection_name("orders.2024").is_ok());
        assert!(validate_collection_name("").is_err());
        assert!(validate_collection_name("a$b").is_err());
        assert!(validate_collection_name("system.users").is_err());
    }

    #[test]
    fn conflicts_are_read_from_the_frontend() {
        assert_eq!(serde_json::from_str::<OnConflict>("\"skip\"").unwrap(), OnConflict::Skip);
        assert_eq!(serde_json::from_str::<OnConflict>("\"replace\"").unwrap(), OnConflict::Replace);
    }
}
