use std::{
    collections::{hash_map::DefaultHasher, HashMap, HashSet},
    hash::{Hash, Hasher},
    sync::atomic::{AtomicBool, Ordering},
};

use mongodb::{
    bson::{doc, Bson, Document},
    Collection, Database,
};
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, State};

use crate::{cancellation, client_for, documents::parse_document, server_errors, values::validate_path, AppState};

const BATCH_SIZE: usize = 500;
const SAMPLES: usize = 20;
// The target's documents are remembered by key while the source is read: past this, it would take too much memory.
const MAX_TARGET_DOCUMENTS: usize = 2_000_000;

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncActions {
    // Copy the documents the target lacks.
    insert: bool,
    // Overwrite the target's documents that differ with the source's.
    update: bool,
    // Delete the target's documents the source doesn't have.
    delete: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRequest {
    source_connection_id: String,
    source_database: String,
    source_collection: String,
    target_connection_id: String,
    target_database: String,
    target_collection: String,
    // Extended JSON, applied to both sides; none compares the whole collections.
    filter: Option<String>,
    // Fields that pair the documents of the two sides; _id when empty.
    #[serde(default)]
    key: Vec<String>,
    // Fields left out of the comparison, such as a time of last change.
    #[serde(default)]
    ignore: Vec<String>,
    // What to change in the target; none only compares.
    apply: Option<SyncActions>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    // "target" while the target is read, "source" while the source is read, "delete" at the end.
    phase: &'static str,
    done: u64,
    total: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSample {
    // The key's values, by field, in canonical Extended JSON.
    key: serde_json::Value,
    source_id: Option<serde_json::Value>,
    target_id: Option<serde_json::Value>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    source_count: u64,
    target_count: u64,
    identical: u64,
    source_only: u64,
    target_only: u64,
    different: u64,
    // Documents that can't be paired: their key is shared with another on the same side, or goes through an array.
    source_ambiguous: u64,
    target_ambiguous: u64,
    source_only_samples: Vec<SyncSample>,
    target_only_samples: Vec<SyncSample>,
    different_samples: Vec<SyncSample>,
    applied: bool,
    inserted: u64,
    updated: u64,
    deleted: u64,
    // Writes the target refused, and why the first was refused.
    failed: u64,
    first_failure: Option<String>,
    cancelled: bool,
}

impl SyncReport {
    fn failed(&mut self, count: u64, reason: Option<String>) {
        self.failed += count;
        if self.first_failure.is_none() {
            self.first_failure = reason;
        }
    }
}

// A hash of what a document holds: the same for the same fields and values whatever their order,
// different when a value has another type.
pub fn fingerprint(document: &Document) -> u64 {
    fn visit(value: &Bson, hasher: &mut DefaultHasher) {
        match value {
            Bson::Document(document) => {
                0u8.hash(hasher);
                document.len().hash(hasher);
                let mut entries: Vec<(&String, &Bson)> = document.iter().collect();
                entries.sort_by(|a, b| a.0.cmp(b.0));
                for (key, value) in entries {
                    key.hash(hasher);
                    visit(value, hasher);
                }
            }
            Bson::Array(items) => {
                1u8.hash(hasher);
                items.len().hash(hasher);
                items.iter().for_each(|item| visit(item, hasher));
            }
            other => {
                2u8.hash(hasher);
                other.clone().into_canonical_extjson().to_string().hash(hasher);
            }
        }
    }

    let mut hasher = DefaultHasher::new();
    visit(&Bson::Document(document.clone()), &mut hasher);
    hasher.finish()
}

fn remove_path(document: &mut Document, path: &str) {
    match path.split_once('.') {
        None => {
            document.remove(path);
        }
        Some((first, rest)) => {
            if let Some(Bson::Document(inner)) = document.get_mut(first) {
                remove_path(inner, rest);
            }
        }
    }
}

// The document as it is compared: without the ignored fields, and without _id when documents
// are paired by other fields, as each side then gives its own.
pub fn comparable(document: &Document, ignore: &[String], by_id: bool) -> Document {
    let mut copy = document.clone();
    ignore.iter().for_each(|path| remove_path(&mut copy, path));
    if !by_id {
        copy.remove("_id");
    }
    copy
}

// The values pairing a document with its counterpart, as text; none when a field goes through an array.
pub fn key_of(document: &Document, key: &[String]) -> Option<(String, Document)> {
    let mut values = Document::new();

    for path in key {
        let value = server_errors::value_at(document, path)?;
        if matches!(value, Bson::Array(_)) {
            return None;
        }
        values.insert(path.clone(), value);
    }

    let text = Bson::Document(values.clone()).into_canonical_extjson().to_string();
    Some((text, values))
}

struct TargetEntry {
    hash: u64,
    id: Bson,
    seen: bool,
    // Another target document has the same key.
    repeated: bool,
}

struct Writes {
    inserts: Vec<Document>,
    replacements: Vec<Document>,
    deletions: Vec<Bson>,
}

async fn flush_inserts(target: &Collection<Document>, batch: Vec<Document>, report: &mut SyncReport) -> Result<(), String> {
    if batch.is_empty() {
        return Ok(());
    }

    let count = batch.len() as u64;
    match target.insert_many(batch).ordered(false).await {
        Ok(_) => report.inserted += count,
        Err(error) => match error.kind.as_ref() {
            mongodb::error::ErrorKind::InsertMany(failure) if failure.write_concern_error.is_none() => {
                let errors = failure.write_errors.as_deref().unwrap_or_default();
                report.inserted += count - errors.len() as u64;
                report.failed(errors.len() as u64, errors.first().map(|error| error.message.clone()));
            }
            _ => return Err(server_errors::describe("copy the documents", &error)),
        },
    }

    Ok(())
}

async fn flush_replacements(database: &Database, collection: &str, batch: Vec<Document>, report: &mut SyncReport) -> Result<(), String> {
    if batch.is_empty() {
        return Ok(());
    }

    let reply = database
        .run_command(doc! { "update": collection, "updates": batch, "ordered": false })
        .await
        .map_err(|error| server_errors::describe("overwrite the documents", &error))?;

    let matched = reply.get("n").and_then(crate::indexes::as_number).unwrap_or(0.0) as u64;
    let errors = reply.get_array("writeErrors").map(|errors| errors.to_vec()).unwrap_or_default();
    let reason = errors.iter().filter_map(Bson::as_document).find_map(|error| error.get_str("errmsg").ok().map(str::to_string));

    report.updated += matched;
    report.failed(errors.len() as u64, reason);
    Ok(())
}

async fn flush_deletions(target: &Collection<Document>, batch: Vec<Bson>, report: &mut SyncReport) -> Result<(), String> {
    if batch.is_empty() {
        return Ok(());
    }

    let result = target
        .delete_many(doc! { "_id": { "$in": batch } })
        .await
        .map_err(|error| server_errors::describe("delete the documents", &error))?;
    report.deleted += result.deleted_count;
    Ok(())
}

fn sample(key: &Document, source_id: Option<&Bson>, target_id: Option<&Bson>) -> SyncSample {
    SyncSample {
        key: Bson::Document(key.clone()).into_canonical_extjson(),
        source_id: source_id.cloned().map(Bson::into_canonical_extjson),
        target_id: target_id.cloned().map(Bson::into_canonical_extjson),
    }
}

pub struct Sides<'a> {
    pub source: Collection<Document>,
    pub target: Collection<Document>,
    pub target_database: &'a Database,
}

// Pairs the documents of two collections by key and compares them; with `actions`, makes the
// target like the source in what was chosen, in the same pass.
pub async fn sync(
    sides: Sides<'_>,
    filter: Document,
    key: &[String],
    ignore: &[String],
    actions: Option<SyncActions>,
    cancel: &AtomicBool,
    progress: impl Fn(SyncProgress),
) -> Result<SyncReport, String> {
    let by_id = key == ["_id"];
    let mut report = SyncReport { applied: actions.is_some(), ..SyncReport::default() };
    let actions = actions.unwrap_or_default();
    let read = |error: mongodb::error::Error| server_errors::describe("read the documents", &error);

    // The target, remembered by key.
    let target_total = sides.target.count_documents(filter.clone()).await.map_err(read)?;
    progress(SyncProgress { phase: "target", done: 0, total: target_total });

    let mut targets: HashMap<String, TargetEntry> = HashMap::new();
    let mut cursor = sides.target.find(filter.clone()).await.map_err(read)?;

    while cursor.advance().await.map_err(read)? {
        let document: Document = cursor.deserialize_current().map_err(|error| server_errors::describe("read a document", &error))?;
        report.target_count += 1;

        if report.target_count.is_multiple_of(1000) {
            if cancel.load(Ordering::Relaxed) {
                report.cancelled = true;
                return Ok(report);
            }
            progress(SyncProgress { phase: "target", done: report.target_count, total: target_total.max(report.target_count) });
        }

        let Some((text, _)) = key_of(&document, key) else {
            report.target_ambiguous += 1;
            continue;
        };

        if let Some(existing) = targets.get_mut(&text) {
            existing.repeated = true;
            report.target_ambiguous += 1;
            continue;
        }

        if targets.len() >= MAX_TARGET_DOCUMENTS {
            return Err(format!(
                "The target has more than {MAX_TARGET_DOCUMENTS} documents to compare. Narrow both sides with a filter."
            ));
        }

        targets.insert(
            text,
            TargetEntry {
                hash: fingerprint(&comparable(&document, ignore, by_id)),
                id: document.get("_id").cloned().unwrap_or(Bson::Null),
                seen: false,
                repeated: false,
            },
        );
    }
    // The first document with a repeated key was counted as paired; it is just as ambiguous.
    report.target_ambiguous += targets.values().filter(|entry| entry.repeated).count() as u64;

    // The source, compared document by document, with the writes gathered in batches.
    let source_total = sides.source.count_documents(filter.clone()).await.map_err(read)?;
    progress(SyncProgress { phase: "source", done: 0, total: source_total });

    let mut writes = Writes { inserts: Vec::new(), replacements: Vec::new(), deletions: Vec::new() };
    let mut source_keys: HashSet<String> = HashSet::new();
    let mut cursor = sides.source.find(filter).await.map_err(read)?;

    while cursor.advance().await.map_err(read)? {
        let document: Document = cursor.deserialize_current().map_err(|error| server_errors::describe("read a document", &error))?;
        report.source_count += 1;

        let Some((text, values)) = key_of(&document, key) else {
            report.source_ambiguous += 1;
            continue;
        };

        if !source_keys.insert(text.clone()) {
            report.source_ambiguous += 1;
            continue;
        }

        match targets.get_mut(&text) {
            None => {
                report.source_only += 1;
                if report.source_only_samples.len() < SAMPLES {
                    report.source_only_samples.push(sample(&values, document.get("_id"), None));
                }
                if actions.insert {
                    let mut copy = document;
                    if !by_id {
                        // The target gives the new document an _id of its own, which can't clash with one it has.
                        copy.remove("_id");
                    }
                    writes.inserts.push(copy);
                }
            }
            Some(entry) if entry.repeated => {
                entry.seen = true;
                report.source_ambiguous += 1;
            }
            Some(entry) => {
                entry.seen = true;

                if entry.hash == fingerprint(&comparable(&document, ignore, by_id)) {
                    report.identical += 1;
                } else {
                    report.different += 1;
                    if report.different_samples.len() < SAMPLES {
                        report.different_samples.push(sample(&values, document.get("_id"), Some(&entry.id)));
                    }
                    if actions.update {
                        let mut replacement = document;
                        replacement.remove("_id");
                        writes.replacements.push(doc! { "q": { "_id": entry.id.clone() }, "u": replacement });
                    }
                }
            }
        }

        if writes.inserts.len() >= BATCH_SIZE || writes.replacements.len() >= BATCH_SIZE || report.source_count.is_multiple_of(1000) {
            if cancel.load(Ordering::Relaxed) {
                report.cancelled = true;
                return Ok(report);
            }
            if writes.inserts.len() >= BATCH_SIZE {
                flush_inserts(&sides.target, std::mem::take(&mut writes.inserts), &mut report).await?;
            }
            if writes.replacements.len() >= BATCH_SIZE {
                flush_replacements(sides.target_database, sides.target.name(), std::mem::take(&mut writes.replacements), &mut report).await?;
            }
            progress(SyncProgress { phase: "source", done: report.source_count, total: source_total.max(report.source_count) });
        }
    }

    flush_inserts(&sides.target, std::mem::take(&mut writes.inserts), &mut report).await?;
    flush_replacements(sides.target_database, sides.target.name(), std::mem::take(&mut writes.replacements), &mut report).await?;

    // What only the target has.
    let left: Vec<(&String, &TargetEntry)> = targets.iter().filter(|(_, entry)| !entry.seen && !entry.repeated).collect();
    report.target_only = left.len() as u64;

    for (text, entry) in &left {
        if report.target_only_samples.len() < SAMPLES {
            let values = serde_json::from_str::<serde_json::Value>(text)
                .ok()
                .and_then(|json| Bson::try_from(json).ok())
                .and_then(|bson| bson.as_document().cloned())
                .unwrap_or_default();
            report.target_only_samples.push(sample(&values, None, Some(&entry.id)));
        }
    }

    if actions.delete {
        progress(SyncProgress { phase: "delete", done: 0, total: report.target_only });
        for chunk in left.chunks(BATCH_SIZE) {
            if cancel.load(Ordering::Relaxed) {
                report.cancelled = true;
                return Ok(report);
            }
            writes.deletions = chunk.iter().map(|(_, entry)| entry.id.clone()).collect();
            flush_deletions(&sides.target, std::mem::take(&mut writes.deletions), &mut report).await?;
            progress(SyncProgress { phase: "delete", done: report.deleted, total: report.target_only });
        }
    }

    Ok(report)
}

fn validate_paths(label: &str, paths: &[String]) -> Result<(), String> {
    paths.iter().try_for_each(|path| validate_path(path).map_err(|_| format!("\"{path}\" is not a field that can be {label}")))
}

#[tauri::command]
pub async fn sync_collections(
    state: State<'_, AppState>,
    request: SyncRequest,
    // Chosen by the caller, so that it can ask for this to be cancelled.
    operation_id: String,
    on_progress: Channel<SyncProgress>,
) -> Result<SyncReport, String> {
    if request.apply.is_some() {
        crate::environments::ensure_writable(&state, &request.target_connection_id)?;
    }

    if request.source_connection_id == request.target_connection_id
        && request.source_database == request.target_database
        && request.source_collection == request.target_collection
    {
        return Err("Choose another collection to compare with".to_string());
    }

    let key: Vec<String> = request.key.iter().map(|field| field.trim().to_string()).filter(|field| !field.is_empty()).collect();
    let key = if key.is_empty() { vec!["_id".to_string()] } else { key };
    let ignore: Vec<String> = request.ignore.iter().map(|field| field.trim().to_string()).filter(|field| !field.is_empty()).collect();
    validate_paths("matched by", &key)?;
    validate_paths("ignored", &ignore)?;
    if ignore.iter().any(|field| key.contains(field)) {
        return Err("A field can't both pair the documents and be ignored".to_string());
    }

    let filter = parse_document("filter", request.filter.as_deref())?.unwrap_or_default();
    let source = client_for(&state, &request.source_connection_id)?.database(&request.source_database).collection(&request.source_collection);
    let target_database = client_for(&state, &request.target_connection_id)?.database(&request.target_database);
    let target = target_database.collection(&request.target_collection);

    let cancel = cancellation::register(&state, &operation_id)?;
    let result = sync(
        Sides { source, target, target_database: &target_database },
        filter,
        &key,
        &ignore,
        request.apply,
        &cancel,
        |progress| {
            // The frontend may be gone; the work itself doesn't depend on it.
            let _ = on_progress.send(progress);
        },
    )
    .await;
    cancellation::unregister(&state, &operation_id);

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprints_ignore_field_order_but_not_types() {
        let a = doc! { "a": 1, "b": { "x": 1, "y": [1, 2] } };
        let reordered = doc! { "b": { "y": [1, 2], "x": 1 }, "a": 1 };
        let retyped = doc! { "a": 1_i64, "b": { "x": 1, "y": [1, 2] } };
        let reordered_array = doc! { "a": 1, "b": { "x": 1, "y": [2, 1] } };

        assert_eq!(fingerprint(&a), fingerprint(&reordered));
        assert_ne!(fingerprint(&a), fingerprint(&retyped));
        assert_ne!(fingerprint(&a), fingerprint(&reordered_array));
    }

    #[test]
    fn ignored_fields_and_foreign_ids_are_left_out() {
        let document = doc! { "_id": 1, "sku": "A", "meta": { "updatedAt": 5, "by": "x" }, "seen": 3 };

        assert_eq!(
            comparable(&document, &["meta.updatedAt".into(), "seen".into(), "missing.path".into()], false),
            doc! { "sku": "A", "meta": { "by": "x" } }
        );
        assert_eq!(comparable(&document, &[], true), document);
    }

    #[test]
    fn keys_are_read_from_fields_and_refuse_arrays() {
        let document = doc! { "_id": 7, "sku": "A", "shop": { "id": 2 }, "tags": ["x"] };

        let (text, values) = key_of(&document, &["sku".into(), "shop.id".into()]).unwrap();
        assert_eq!(values, doc! { "sku": "A", "shop.id": 2 });
        assert_eq!(key_of(&doc! { "shop": { "id": 2 }, "sku": "A" }, &["sku".into(), "shop.id".into()]).unwrap().0, text);
        assert_eq!(key_of(&doc! { "sku": "A" }, &["sku".into(), "shop.id".into()]).unwrap().1, doc! { "sku": "A", "shop.id": Bson::Null });
        assert!(key_of(&document, &["tags".into()]).is_none());
        assert_ne!(key_of(&doc! { "_id": 7 }, &["_id".into()]).unwrap().0, key_of(&doc! { "_id": 7_i64 }, &["_id".into()]).unwrap().0);
    }

    #[test]
    fn requests_read_their_defaults() {
        let request: SyncRequest = serde_json::from_value(serde_json::json!({
            "sourceConnectionId": "a", "sourceDatabase": "d", "sourceCollection": "c",
            "targetConnectionId": "b", "targetDatabase": "d", "targetCollection": "c",
        }))
        .unwrap();

        assert!(request.key.is_empty() && request.ignore.is_empty() && request.apply.is_none() && request.filter.is_none());
    }
}
