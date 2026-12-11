use std::sync::atomic::{AtomicBool, Ordering};

use mongodb::{
    bson::{doc, Bson, Document},
    Client, Database,
};
use serde::Serialize;
use tauri::{ipc::Channel, State};

use crate::{cancellation, client_for, server_errors, AppState};

// Documents sent to the target per insert.
const BATCH_SIZE: usize = 1000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneProgress {
    // "copying" while documents are being copied, "indexing" while indexes are being built,
    // "verifying" while a rename checks the copy against the original.
    phase: &'static str,
    collection: String,
    collection_index: usize,
    collection_count: usize,
    // Documents copied so far, across all collections.
    documents: u64,
}

impl CloneProgress {
    // The step of a rename that follows a completed copy.
    pub(crate) fn verifying(database: &str) -> Self {
        Self { phase: "verifying", collection: database.to_string(), collection_index: 0, collection_count: 0, documents: 0 }
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneSummary {
    pub(crate) collections: usize,
    pub(crate) documents: u64,
    pub(crate) indexes: usize,
    // True when the clone was stopped on request; the partial copy is removed in that case.
    pub(crate) cancelled: bool,
}

#[derive(Debug, PartialEq)]
struct CollectionPlan {
    name: String,
    is_view: bool,
    // The command that recreates it with the same options.
    create: Document,
}

pub(crate) fn validate_database_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Enter a name for the new database".to_string());
    }

    if name.len() > 63 {
        return Err("A database name can be at most 63 characters long".to_string());
    }

    if let Some(invalid) = name.chars().find(|character| "/\\. \"$*<>:|?".contains(*character) || character.is_control()) {
        return Err(format!("A database name can't contain \"{invalid}\""));
    }

    Ok(())
}

// What to recreate in the target, from the entries of a listCollections reply: collections first,
// then views, which may read from them. Internal collections are left to the server.
fn plan_collections(specs: &[Bson]) -> Vec<CollectionPlan> {
    let mut plans: Vec<CollectionPlan> = specs
        .iter()
        .filter_map(Bson::as_document)
        .filter_map(|spec| {
            let name = spec.get_str("name").ok()?;

            if name.starts_with("system.") {
                return None;
            }

            let mut create = doc! { "create": name };

            if let Ok(options) = spec.get_document("options") {
                create.extend(options.clone());
            }

            Some(CollectionPlan {
                name: name.to_string(),
                is_view: spec.get_str("type").ok() == Some("view"),
                create,
            })
        })
        .collect();

    // Stable: collections and views each keep the order the server listed them in.
    plans.sort_by_key(|plan| plan.is_view);
    plans
}

// Turns an entry of a listIndexes reply into one for createIndexes. The index on _id always exists already.
pub(crate) fn index_spec_for_clone(index: &Document) -> Option<Document> {
    if index.get_str("name").ok() == Some("_id_") {
        return None;
    }

    let mut key = Document::new();

    for (field, value) in index.get_document("key").ok()? {
        match field.as_str() {
            // A text index reports an internal key; its real fields are the ones in "weights".
            "_fts" => {
                for (field, _) in index.get_document("weights").ok()? {
                    key.insert(field, "text");
                }
            }
            "_ftsx" => {}
            _ => {
                key.insert(field, value.clone());
            }
        }
    }

    let mut spec = doc! { "key": key };

    for (option, value) in index {
        // "ns" names the source collection, "v" and "background" are decided by the target server.
        if !["key", "ns", "v", "background"].contains(&option.as_str()) {
            spec.insert(option, value.clone());
        }
    }

    Some(spec)
}

pub(crate) fn first_batch(reply: &Document) -> Result<&Vec<Bson>, String> {
    reply
        .get_document("cursor")
        .and_then(|cursor| cursor.get_array("firstBatch"))
        .map_err(|error| format!("Unexpected reply from the server: {error}"))
}

struct Copy<'a> {
    source: &'a Database,
    target: &'a Database,
    cancel: &'a AtomicBool,
    on_progress: &'a Channel<CloneProgress>,
}

impl Copy<'_> {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    // Copies every document of a collection; returns how many, or None when cancelled.
    async fn documents(&self, name: &str, mut report: impl FnMut(u64)) -> Result<Option<u64>, String> {
        let target = self.target.collection::<Document>(name);
        let mut cursor = self
            .source
            .collection::<Document>(name)
            .find(doc! {})
            .await
            .map_err(|error| server_errors::describe(&format!("read {name}"), &error))?;

        let mut copied = 0;
        let mut batch = Vec::with_capacity(BATCH_SIZE);

        loop {
            let more = cursor
                .advance()
                .await
                .map_err(|error| server_errors::describe(&format!("read {name}"), &error))?;

            if more {
                batch.push(
                    cursor
                        .deserialize_current()
                        .map_err(|error| server_errors::describe(&format!("read a document of {name}"), &error))?,
                );
            }

            if batch.len() == BATCH_SIZE || (!more && !batch.is_empty()) {
                if self.cancelled() {
                    return Ok(None);
                }

                copied += batch.len() as u64;
                target
                    .insert_many(batch.drain(..))
                    .await
                    .map_err(|error| server_errors::describe(&format!("write to {name}"), &error))?;
                report(copied);
            }

            if !more {
                return Ok(Some(copied));
            }
        }
    }

    // Recreates the indexes of a collection; returns how many.
    async fn indexes(&self, name: &str) -> Result<usize, String> {
        let reply = self
            .source
            .run_command(doc! { "listIndexes": name })
            .await
            .map_err(|error| server_errors::describe(&format!("list the indexes of {name}"), &error))?;

        let specs: Vec<Document> = first_batch(&reply)?
            .iter()
            .filter_map(Bson::as_document)
            .filter_map(index_spec_for_clone)
            .collect();

        if specs.is_empty() {
            return Ok(0);
        }

        let count = specs.len();

        self.target
            .run_command(doc! { "createIndexes": name, "indexes": specs })
            .await
            .map_err(|error| server_errors::describe(&format!("create the indexes of {name}"), &error))?;

        Ok(count)
    }

    async fn run(&self) -> Result<CloneSummary, String> {
        let reply = self
            .source
            // One batch large enough for any realistic database, so nothing is left behind a cursor.
            .run_command(doc! { "listCollections": 1, "cursor": { "batchSize": 100_000 } })
            .await
            .map_err(|error| server_errors::describe("list the collections", &error))?;

        let plans = plan_collections(first_batch(&reply)?);

        if plans.is_empty() {
            return Err("The database has no collections to clone".to_string());
        }

        let mut summary = CloneSummary::default();

        for (index, plan) in plans.iter().enumerate() {
            let progress = |phase: &'static str, documents: u64| {
                // The frontend may be gone; the clone itself doesn't depend on it.
                let _ = self.on_progress.send(CloneProgress {
                    phase,
                    collection: plan.name.clone(),
                    collection_index: index,
                    collection_count: plans.len(),
                    documents,
                });
            };

            if self.cancelled() {
                summary.cancelled = true;
                return Ok(summary);
            }

            progress("copying", summary.documents);

            self.target
                .run_command(plan.create.clone())
                .await
                .map_err(|error| format!("Failed to create {}: {error}", plan.name))?;

            if !plan.is_view {
                let before = summary.documents;

                match self.documents(&plan.name, |copied| progress("copying", before + copied)).await? {
                    Some(copied) => summary.documents += copied,
                    None => {
                        summary.cancelled = true;
                        return Ok(summary);
                    }
                }

                // After the data: building an index once is faster than maintaining it per insert.
                progress("indexing", summary.documents);
                summary.indexes += self.indexes(&plan.name).await?;
            }

            summary.collections += 1;
        }

        Ok(summary)
    }
}

async fn target_is_free(client: &Client, target_name: &str) -> Result<(), String> {
    let existing = client
        .list_database_names()
        .await
        .map_err(|error| server_errors::describe("list the databases", &error))?;

    // Names that differ only by case can't coexist on a deployment.
    if existing.iter().any(|name| name.eq_ignore_ascii_case(target_name)) {
        return Err(format!("A database named \"{target_name}\" already exists"));
    }

    Ok(())
}

// Copies a database to a new one on the same deployment: collections with their options,
// documents, indexes and views. The target must not exist; a copy that fails or is cancelled is removed.
pub(crate) async fn copy_database(
    client: &Client,
    source_name: &str,
    target_name: &str,
    cancel: &AtomicBool,
    on_progress: &Channel<CloneProgress>,
) -> Result<CloneSummary, String> {
    validate_database_name(target_name)?;
    target_is_free(client, target_name).await?;

    let source = client.database(source_name);
    let target = client.database(target_name);

    let result = Copy { source: &source, target: &target, cancel, on_progress }.run().await;

    // The target did not exist before this call, so whatever is there is this copy's partial result:
    // remove it rather than leave something that looks like a complete database.
    if !matches!(&result, Ok(summary) if !summary.cancelled) {
        let _ = target.drop().await;
    }

    result
}

#[tauri::command]
pub async fn clone_database(
    state: State<'_, AppState>,
    connection_id: String,
    source_name: String,
    target_name: String,
    // Chosen by the caller, so that it can ask for this clone to be cancelled.
    operation_id: String,
    on_progress: Channel<CloneProgress>,
) -> Result<CloneSummary, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let client = client_for(&state, &connection_id)?;
    let cancel = cancellation::register(&state, &operation_id)?;

    let result = copy_database(&client, &source_name, target_name.trim(), &cancel, &on_progress).await;

    cancellation::unregister(&state, &operation_id);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn database_names_are_checked() {
        assert!(validate_database_name("shop_copy").is_ok());
        assert!(validate_database_name("shop-2026").is_ok());

        for name in ["", "a.b", "a b", "a/b", "a$b", "a\"b", &"x".repeat(64)] {
            assert!(validate_database_name(name).is_err(), "{name:?} should be refused");
        }
    }

    #[test]
    fn collections_come_before_views_and_keep_their_options() {
        let specs = vec![
            Bson::Document(doc! { "name": "recent", "type": "view", "options": { "viewOn": "orders", "pipeline": [{ "$limit": 5 }] } }),
            Bson::Document(doc! { "name": "system.views", "type": "collection", "options": {} }),
            Bson::Document(doc! { "name": "orders", "type": "collection", "options": {} }),
            Bson::Document(doc! { "name": "system.buckets.metrics", "type": "collection", "options": {} }),
            Bson::Document(doc! { "name": "log", "type": "collection", "options": { "capped": true, "size": 1024 } }),
            Bson::Document(doc! { "name": "metrics", "type": "timeseries", "options": { "timeseries": { "timeField": "ts" } } }),
        ];

        assert_eq!(
            plan_collections(&specs),
            vec![
                CollectionPlan { name: "orders".into(), is_view: false, create: doc! { "create": "orders" } },
                CollectionPlan {
                    name: "log".into(),
                    is_view: false,
                    create: doc! { "create": "log", "capped": true, "size": 1024 },
                },
                CollectionPlan {
                    name: "metrics".into(),
                    is_view: false,
                    create: doc! { "create": "metrics", "timeseries": { "timeField": "ts" } },
                },
                CollectionPlan {
                    name: "recent".into(),
                    is_view: true,
                    create: doc! { "create": "recent", "viewOn": "orders", "pipeline": [{ "$limit": 5 }] },
                },
            ]
        );
    }

    #[test]
    fn index_specs_drop_what_belongs_to_the_source() {
        let spec = index_spec_for_clone(&doc! {
            "v": 2,
            "key": { "status": 1, "total": -1 },
            "name": "status_1_total_-1",
            "ns": "shop.orders",
            "unique": true,
            "background": true,
            "partialFilterExpression": { "total": { "$gt": 5 } },
        })
        .unwrap();

        assert_eq!(
            spec,
            doc! {
                "key": { "status": 1, "total": -1 },
                "name": "status_1_total_-1",
                "unique": true,
                "partialFilterExpression": { "total": { "$gt": 5 } },
            }
        );
    }

    #[test]
    fn the_id_index_is_not_recreated() {
        assert!(index_spec_for_clone(&doc! { "v": 2, "key": { "_id": 1 }, "name": "_id_" }).is_none());
    }

    #[test]
    fn text_indexes_get_their_real_fields_back() {
        let spec = index_spec_for_clone(&doc! {
            "v": 2,
            "key": { "category": 1, "_fts": "text", "_ftsx": 1 },
            "name": "search",
            "weights": { "body": 1, "title": 10 },
            "default_language": "english",
            "textIndexVersion": 3,
        })
        .unwrap();

        assert_eq!(
            spec,
            doc! {
                "key": { "category": 1, "body": "text", "title": "text" },
                "name": "search",
                "weights": { "body": 1, "title": 10 },
                "default_language": "english",
                "textIndexVersion": 3,
            }
        );
    }
}
