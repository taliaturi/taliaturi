use std::time::Instant;

use mongodb::{
    bson::{doc, Bson, Document},
    options::IndexOptions,
    Collection, Database, IndexModel,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{aggregate, client_for, server_errors, AppState};

// Documents shown when a find says nothing about how many; the shell shows 20 at a time.
const DEFAULT_LIMIT: i64 = 50;
const MAX_DOCUMENTS: i64 = 1000;

// Database commands that only read: run on a locked production connection too.
const READ_COMMANDS: [&str; 26] = [
    "ping",
    "hello",
    "isMaster",
    "ismaster",
    "buildInfo",
    "buildinfo",
    "serverStatus",
    "hostInfo",
    "dbStats",
    "collStats",
    "listCollections",
    "listIndexes",
    "listDatabases",
    "connectionStatus",
    "currentOp",
    "count",
    "distinct",
    "find",
    "explain",
    "usersInfo",
    "rolesInfo",
    "getParameter",
    "getCmdLineOpts",
    "replSetGetStatus",
    "validate",
    "dataSize",
];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainCall {
    method: String,
    #[serde(default)]
    args: Vec<serde_json::Value>,
}

// A statement as the frontend reads it: db.<collection>.<method>(…).<chain>(…), db.<method>(…), or show dbs.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "target", rename_all = "camelCase")]
pub enum ShellCall {
    #[serde(rename_all = "camelCase")]
    Collection {
        collection: String,
        method: String,
        #[serde(default)]
        args: Vec<serde_json::Value>,
        #[serde(default)]
        chain: Vec<ChainCall>,
    },
    #[serde(rename_all = "camelCase")]
    Database {
        method: String,
        #[serde(default)]
        args: Vec<serde_json::Value>,
    },
    // show dbs
    Databases,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellResult {
    // Documents a read returned, in canonical Extended JSON.
    documents: Option<Vec<serde_json::Value>>,
    // True when there are more documents than those returned.
    more: bool,
    // A single value: a count, a document, a list of names, a command's reply.
    value: Option<serde_json::Value>,
    // What a write did, in words.
    message: Option<String>,
    millis: u64,
}

fn arg(args: &[serde_json::Value], index: usize) -> Result<Option<Bson>, String> {
    match args.get(index) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(value) => Bson::try_from(value.clone()).map(Some).map_err(|error| format!("Argument {} is not valid: {error}", index + 1)),
    }
}

fn document(args: &[serde_json::Value], index: usize, what: &str) -> Result<Option<Document>, String> {
    match arg(args, index)? {
        None => Ok(None),
        Some(Bson::Document(document)) => Ok(Some(document)),
        Some(_) => Err(format!("{what} must be a document: {{ … }}")),
    }
}

fn required(args: &[serde_json::Value], index: usize, what: &str) -> Result<Document, String> {
    document(args, index, what)?.ok_or_else(|| format!("Give the {what}"))
}

fn number(args: &[serde_json::Value], index: usize, what: &str) -> Result<i64, String> {
    match arg(args, index)? {
        Some(value) => crate::indexes::as_number(&value).map(|number| number as i64).ok_or_else(|| format!("{what} takes a number")),
        None => Err(format!("{what} takes a number")),
    }
}

fn upsert(args: &[serde_json::Value], index: usize) -> Result<bool, String> {
    Ok(document(args, index, "The options")?.and_then(|options| options.get_bool("upsert").ok()).unwrap_or(false))
}

// Turns a driver error into a sentence about what failed.
fn failed(action: &'static str) -> impl Fn(mongodb::error::Error) -> String {
    move |error| server_errors::describe(action, &error)
}

fn json(value: Bson) -> serde_json::Value {
    value.into_canonical_extjson()
}

fn plural(count: u64, noun: &str) -> String {
    format!("{count} {noun}{}", if count == 1 { "" } else { "s" })
}

// Whether a statement changes data, so that it is refused on a locked production connection.
pub fn writes(call: &ShellCall) -> Result<bool, String> {
    Ok(match call {
        ShellCall::Databases => false,
        ShellCall::Database { method, args } => match method.as_str() {
            "getCollectionNames" | "stats" | "getName" => false,
            "runCommand" | "adminCommand" => {
                let command = required(args, 0, "command")?;
                let name = command.keys().next().cloned().unwrap_or_default();
                let pipeline_writes = command
                    .get_array("pipeline")
                    .map(|stages| stages.iter().filter_map(Bson::as_document).any(|stage| stage.contains_key("$out") || stage.contains_key("$merge")))
                    .unwrap_or(false);
                !(READ_COMMANDS.contains(&name.as_str()) || (name == "aggregate" && !pipeline_writes))
            }
            _ => true,
        },
        ShellCall::Collection { method, args, .. } => match method.as_str() {
            "find" | "findOne" | "countDocuments" | "estimatedDocumentCount" | "count" | "distinct" | "getIndexes" | "stats" => false,
            "aggregate" => {
                let stages = match arg(args, 0)? {
                    Some(Bson::Array(stages)) => stages,
                    _ => Vec::new(),
                };
                stages.iter().filter_map(Bson::as_document).any(|stage| stage.contains_key("$out") || stage.contains_key("$merge"))
            }
            _ => true,
        },
    })
}

async fn find(collection: &Collection<Document>, args: &[serde_json::Value], chain: &[ChainCall]) -> Result<ShellResult, String> {
    let filter = document(args, 0, "The filter")?.unwrap_or_default();
    let mut projection = document(args, 1, "The projection")?;
    let mut sort = None;
    let mut skip = None;
    let mut limit = None;
    let mut explain = false;
    let mut count = false;

    for call in chain {
        match call.method.as_str() {
            "sort" => sort = Some(required(&call.args, 0, "sort")?),
            "limit" => limit = Some(number(&call.args, 0, "limit")?),
            "skip" => skip = Some(number(&call.args, 0, "skip")?),
            "projection" | "project" => projection = Some(required(&call.args, 0, "projection")?),
            "explain" => explain = true,
            "count" | "itcount" | "size" => count = true,
            "toArray" | "pretty" => {}
            other => return Err(format!(".{other}() can't follow find() here")),
        }
    }

    if count {
        let counted = collection.count_documents(filter).await.map_err(|error| server_errors::describe("count", &error))?;
        return Ok(ShellResult { value: Some(serde_json::json!(counted)), ..ShellResult::default() });
    }

    if explain {
        let mut command = doc! { "find": collection.name(), "filter": filter };
        if let Some(sort) = sort {
            command.insert("sort", sort);
        }
        let reply = collection
            .client()
            .database(&collection.namespace().db)
            .run_command(doc! { "explain": command, "verbosity": "executionStats" })
            .await
            .map_err(|error| server_errors::describe("explain", &error))?;
        return Ok(ShellResult { value: Some(json(Bson::Document(reply))), ..ShellResult::default() });
    }

    let shown = limit.filter(|limit| *limit > 0).unwrap_or(DEFAULT_LIMIT).min(MAX_DOCUMENTS);
    let mut find = collection.find(filter).limit(shown + 1);
    if let Some(projection) = projection {
        find = find.projection(projection);
    }
    if let Some(sort) = sort {
        find = find.sort(sort);
    }
    if let Some(skip) = skip {
        find = find.skip(skip.max(0) as u64);
    }

    let mut cursor = find.await.map_err(|error| server_errors::describe("find", &error))?;
    let mut documents = Vec::new();
    let mut more = false;
    while cursor.advance().await.map_err(|error| server_errors::describe("find", &error))? {
        if documents.len() as i64 == shown {
            more = true;
            break;
        }
        let document: Document = cursor.deserialize_current().map_err(|error| error.to_string())?;
        documents.push(json(Bson::Document(document)));
    }

    // A limit asked for is a limit: there are no more beyond it to speak of.
    if limit.is_some_and(|limit| limit > 0 && limit <= MAX_DOCUMENTS) {
        more = false;
    }

    Ok(ShellResult { documents: Some(documents), more, ..ShellResult::default() })
}

async fn collection_call(database: &Database, name: &str, method: &str, args: &[serde_json::Value], chain: &[ChainCall]) -> Result<ShellResult, String> {
    let collection = database.collection::<Document>(name);
    let value = |value: Bson| Ok(ShellResult { value: Some(json(value)), ..ShellResult::default() });
    let message = |text: String| Ok(ShellResult { message: Some(text), ..ShellResult::default() });

    if !chain.is_empty() && method != "find" {
        return Err(format!(".{}() can only follow find()", chain[0].method));
    }

    match method {
        "find" => find(&collection, args, chain).await,
        "findOne" => {
            let mut find = collection.find_one(document(args, 0, "The filter")?.unwrap_or_default());
            if let Some(projection) = document(args, 1, "The projection")? {
                find = find.projection(projection);
            }
            value(find.await.map_err(failed("find"))?.map(Bson::Document).unwrap_or(Bson::Null))
        }
        "countDocuments" | "count" => value(Bson::Int64(
            collection.count_documents(document(args, 0, "The filter")?.unwrap_or_default()).await.map_err(failed("count"))? as i64,
        )),
        "estimatedDocumentCount" => value(Bson::Int64(collection.estimated_document_count().await.map_err(failed("count"))? as i64)),
        "distinct" => {
            let field = match arg(args, 0)? {
                Some(Bson::String(field)) => field,
                _ => return Err("distinct takes the name of a field, in quotes".to_string()),
            };
            let values = collection
                .distinct(&field, document(args, 1, "The filter")?.unwrap_or_default())
                .await
                .map_err(failed("list the values"))?;
            value(Bson::Array(values))
        }
        "aggregate" => {
            let pipeline = match args.first() {
                Some(stages @ serde_json::Value::Array(_)) => stages.to_string(),
                _ => return Err("aggregate takes a list of stages: [ { $match: … }, … ]".to_string()),
            };
            let stages = aggregate::parse_pipeline(&pipeline)?;
            let written_to = aggregate::written_collection(&stages);
            let mut cursor = collection.aggregate(stages).allow_disk_use(true).await.map_err(failed("run the pipeline"))?;
            let mut documents = Vec::new();
            let mut more = false;
            while cursor.advance().await.map_err(failed("run the pipeline"))? {
                if documents.len() as i64 == MAX_DOCUMENTS {
                    more = true;
                    break;
                }
                documents.push(json(Bson::Document(cursor.deserialize_current().map_err(|error| error.to_string())?)));
            }
            match written_to {
                Some(target) => message(format!("The results were written to {target}.")),
                None => Ok(ShellResult { documents: Some(documents), more, ..ShellResult::default() }),
            }
        }
        "insertOne" => {
            let result = collection.insert_one(required(args, 0, "document")?).await.map_err(failed("insert the document"))?;
            message(format!("Inserted one document, _id {}.", json(result.inserted_id)))
        }
        "insertMany" => {
            let documents = match arg(args, 0)? {
                Some(Bson::Array(items)) => items
                    .into_iter()
                    .map(|item| match item {
                        Bson::Document(document) => Ok(document),
                        _ => Err("insertMany takes a list of documents".to_string()),
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                _ => return Err("insertMany takes a list of documents: [ { … }, … ]".to_string()),
            };
            let result = collection.insert_many(documents).await.map_err(failed("insert the documents"))?;
            message(format!("Inserted {}.", plural(result.inserted_ids.len() as u64, "document")))
        }
        "updateOne" | "updateMany" => {
            let filter = required(args, 0, "filter")?;
            let upsert = upsert(args, 2)?;
            let result = match arg(args, 1)? {
                Some(Bson::Document(update)) if method == "updateOne" => collection.update_one(filter, update).upsert(upsert).await,
                Some(Bson::Document(update)) => collection.update_many(filter, update).upsert(upsert).await,
                Some(Bson::Array(stages)) => {
                    let pipeline: Vec<Document> = stages.into_iter().filter_map(|stage| stage.as_document().cloned()).collect();
                    if method == "updateOne" {
                        collection.update_one(filter, pipeline).upsert(upsert).await
                    } else {
                        collection.update_many(filter, pipeline).upsert(upsert).await
                    }
                }
                _ => return Err(format!("{method} takes a filter and an update, such as {{ $set: {{ … }} }}")),
            }
            .map_err(failed("update"))?;
            message(match result.upserted_id {
                Some(id) => format!("No document matched; one was inserted, _id {}.", json(id)),
                None => format!("Matched {}, changed {}.", plural(result.matched_count, "document"), result.modified_count),
            })
        }
        "replaceOne" => {
            let result = collection
                .replace_one(required(args, 0, "filter")?, required(args, 1, "replacement")?)
                .upsert(upsert(args, 2)?)
                .await
                .map_err(failed("replace the document"))?;
            message(match result.upserted_id {
                Some(id) => format!("No document matched; one was inserted, _id {}.", json(id)),
                None => format!("Matched {}, replaced {}.", plural(result.matched_count, "document"), result.modified_count),
            })
        }
        "deleteOne" | "deleteMany" => {
            let filter = required(args, 0, "filter")?;
            let result = if method == "deleteOne" { collection.delete_one(filter).await } else { collection.delete_many(filter).await }
                .map_err(failed("delete"))?;
            message(format!("Deleted {}.", plural(result.deleted_count, "document")))
        }
        "createIndex" => {
            let keys = required(args, 0, "index keys")?;
            let options = match document(args, 1, "The options")? {
                Some(options) => Some(mongodb::bson::deserialize_from_document::<IndexOptions>(options).map_err(|error| format!("The index options are not valid: {error}"))?),
                None => None,
            };
            let result = collection
                .create_index(IndexModel::builder().keys(keys).options(options).build())
                .await
                .map_err(failed("create the index"))?;
            message(format!("Created the index {}.", result.index_name))
        }
        "dropIndex" => {
            let index = match arg(args, 0)? {
                Some(index @ (Bson::String(_) | Bson::Document(_))) => index,
                _ => return Err("dropIndex takes the name of the index, or its keys".to_string()),
            };
            let shown = match &index {
                Bson::String(name) => name.clone(),
                keys => json(keys.clone()).to_string(),
            };
            database.run_command(doc! { "dropIndexes": name, "index": index }).await.map_err(failed("drop the index"))?;
            message(format!("Dropped the index {shown}."))
        }
        "getIndexes" => {
            let reply = database.run_command(doc! { "listIndexes": name }).await.map_err(failed("list the indexes"))?;
            value(Bson::Array(crate::clone::first_batch(&reply)?.clone()))
        }
        "stats" => value(Bson::Document(database.run_command(doc! { "collStats": name }).await.map_err(failed("read the statistics"))?)),
        "drop" => {
            collection.drop().await.map_err(failed("drop the collection"))?;
            message(format!("Dropped the collection {name}."))
        }
        other => Err(format!("{other}() is not something Taliaturi runs on a collection")),
    }
}

// Documents shown before and after in a preview.
const PREVIEW_SAMPLE: i64 = 10;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSample {
    // None for a document an insert would add.
    before: Option<serde_json::Value>,
    // None for a document a delete would remove, or when what it would become can't be worked out.
    after: Option<serde_json::Value>,
}

// What a statement would do, worked out without doing it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WritePreview {
    // "update", "replace", "delete", "insert", "drop" or "dropDatabase".
    action: String,
    // The documents it would touch: matched by an update, a replacement or a delete, given to an insert, held by a
    // collection dropped; the collections, for a database dropped.
    count: u64,
    // The documents of the collection, to set the count against.
    total: u64,
    // Nothing matches and the statement would insert a document instead.
    upsert: bool,
    // Some of those documents, as they are and as they would be.
    samples: Vec<PreviewSample>,
    // Why what they would become isn't shown, when it isn't.
    unknown_after: Option<String>,
}

async fn sample(collection: &Collection<Document>, filter: Document, limit: i64) -> Result<Vec<Document>, String> {
    let mut cursor = collection.find(filter).limit(limit).await.map_err(failed("read the documents"))?;
    let mut documents = Vec::new();
    while cursor.advance().await.map_err(failed("read the documents"))? {
        documents.push(cursor.deserialize_current().map_err(|error| error.to_string())?);
    }
    Ok(documents)
}

// The documents as an update would leave them, worked out by the server without writing: the update as stages
// run on these documents. Matched to them by _id.
async fn updated(collection: &Collection<Document>, before: &[Document], update: &Bson) -> Result<Vec<Option<Document>>, String> {
    let stages = crate::dry_run::stages_for(update)?;
    let ids: Vec<Bson> = before.iter().filter_map(|document| document.get("_id").cloned()).collect();
    let mut pipeline = vec![doc! { "$match": { "_id": { "$in": ids } } }];
    pipeline.extend(stages);

    let mut cursor = collection.aggregate(pipeline).await.map_err(failed("work out the result"))?;
    let mut after = Vec::new();
    while cursor.advance().await.map_err(failed("work out the result"))? {
        after.push(cursor.deserialize_current().map_err(|error| error.to_string())?);
    }
    Ok(before
        .iter()
        .map(|document| after.iter().find(|candidate| candidate.get("_id") == document.get("_id")).cloned())
        .collect())
}

async fn preview_collection(database: &Database, name: &str, method: &str, args: &[serde_json::Value]) -> Result<Option<WritePreview>, String> {
    let collection = database.collection::<Document>(name);
    let total = || async { collection.estimated_document_count().await.map_err(failed("count the documents")) };
    let as_json = |document: Document| json(Bson::Document(document));
    let one = method.ends_with("One");

    let preview = match method {
        "updateOne" | "updateMany" | "replaceOne" => {
            let filter = required(args, 0, "filter")?;
            let matched = collection.count_documents(filter.clone()).await.map_err(failed("count the documents"))?;
            let count = if one { matched.min(1) } else { matched };
            let before = sample(&collection, filter, if one { 1 } else { PREVIEW_SAMPLE }).await?;

            let (after, unknown_after) = if method == "replaceOne" {
                let replacement = required(args, 1, "replacement")?;
                let after = before
                    .iter()
                    .map(|document| {
                        let mut replaced = doc! { "_id": document.get("_id").cloned().unwrap_or(Bson::Null) };
                        replaced.extend(replacement.clone().into_iter().filter(|(key, _)| key != "_id"));
                        Some(replaced)
                    })
                    .collect();
                (after, None)
            } else {
                let update = arg(args, 1)?.ok_or_else(|| format!("{method} takes a filter and an update"))?;
                match updated(&collection, &before, &update).await {
                    Ok(after) => (after, None),
                    Err(reason) => (vec![None; before.len()], Some(reason)),
                }
            };

            WritePreview {
                action: if method == "replaceOne" { "replace" } else { "update" }.to_string(),
                count,
                total: total().await?,
                upsert: matched == 0 && upsert(args, 2)?,
                samples: before
                    .into_iter()
                    .zip(after)
                    .map(|(before, after)| PreviewSample { before: Some(as_json(before)), after: after.map(as_json) })
                    .collect(),
                unknown_after,
            }
        }
        "deleteOne" | "deleteMany" => {
            let filter = required(args, 0, "filter")?;
            let matched = collection.count_documents(filter.clone()).await.map_err(failed("count the documents"))?;
            let before = sample(&collection, filter, if one { 1 } else { PREVIEW_SAMPLE }).await?;
            WritePreview {
                action: "delete".to_string(),
                count: if one { matched.min(1) } else { matched },
                total: total().await?,
                upsert: false,
                samples: before.into_iter().map(|before| PreviewSample { before: Some(as_json(before)), after: None }).collect(),
                unknown_after: None,
            }
        }
        "insertOne" | "insertMany" => {
            let documents = match (method, arg(args, 0)?) {
                ("insertOne", Some(Bson::Document(document))) => vec![document],
                ("insertMany", Some(Bson::Array(items))) => items.into_iter().filter_map(|item| item.as_document().cloned()).collect(),
                _ => return Ok(None),
            };
            WritePreview {
                action: "insert".to_string(),
                count: documents.len() as u64,
                total: total().await?,
                upsert: false,
                samples: documents
                    .into_iter()
                    .take(PREVIEW_SAMPLE as usize)
                    .map(|document| PreviewSample { before: None, after: Some(as_json(document)) })
                    .collect(),
                unknown_after: None,
            }
        }
        "drop" => {
            let count = total().await?;
            WritePreview { action: "drop".to_string(), count, total: count, upsert: false, samples: Vec::new(), unknown_after: None }
        }
        _ => return Ok(None),
    };
    Ok(Some(preview))
}

// What a statement would do, without doing it; None for statements that only read, or whose effect isn't
// worked out (creating or dropping an index, commands).
#[tauri::command]
pub async fn preview_shell(state: State<'_, AppState>, connection_id: String, database_name: String, call: ShellCall) -> Result<Option<WritePreview>, String> {
    let database = client_for(&state, &connection_id)?.database(&database_name);
    match &call {
        ShellCall::Collection { collection, method, args, .. } => preview_collection(&database, collection, method, args).await,
        ShellCall::Database { method, .. } if method == "dropDatabase" => {
            let collections = database.list_collection_names().await.map_err(failed("list the collections"))?;
            Ok(Some(WritePreview {
                action: "dropDatabase".to_string(),
                count: collections.len() as u64,
                total: collections.len() as u64,
                upsert: false,
                samples: Vec::new(),
                unknown_after: None,
            }))
        }
        _ => Ok(None),
    }
}

#[tauri::command]
pub async fn run_shell(state: State<'_, AppState>, connection_id: String, database_name: String, call: ShellCall) -> Result<ShellResult, String> {
    if writes(&call)? {
        crate::environments::ensure_writable(&state, &connection_id)?;
    }

    let client = client_for(&state, &connection_id)?;
    let database = client.database(&database_name);
    let started = Instant::now();

    let mut result = match &call {
        ShellCall::Databases => {
            let databases = client.list_databases().await.map_err(|error| server_errors::describe("list the databases", &error))?;
            ShellResult {
                value: Some(serde_json::Value::Array(
                    databases.into_iter().map(|database| serde_json::json!({ "name": database.name, "sizeOnDisk": database.size_on_disk })).collect(),
                )),
                ..ShellResult::default()
            }
        }
        ShellCall::Database { method, args } => match method.as_str() {
            "getCollectionNames" => {
                let mut names = database.list_collection_names().await.map_err(|error| server_errors::describe("list the collections", &error))?;
                names.sort();
                ShellResult { value: Some(serde_json::json!(names)), ..ShellResult::default() }
            }
            "getName" => ShellResult { value: Some(serde_json::json!(database_name)), ..ShellResult::default() },
            "stats" => ShellResult {
                value: Some(json(Bson::Document(database.run_command(doc! { "dbStats": 1 }).await.map_err(|error| server_errors::describe("read the statistics", &error))?))),
                ..ShellResult::default()
            },
            "runCommand" | "adminCommand" => {
                let target = if method == "adminCommand" { client.database("admin") } else { database.clone() };
                let reply = target.run_command(required(args, 0, "command")?).await.map_err(|error| server_errors::describe("run the command", &error))?;
                ShellResult { value: Some(json(Bson::Document(reply))), ..ShellResult::default() }
            }
            "dropDatabase" => {
                database.drop().await.map_err(|error| server_errors::describe("drop the database", &error))?;
                ShellResult { message: Some(format!("Dropped the database {database_name}.")), ..ShellResult::default() }
            }
            other => return Err(format!("db.{other}() is not something Taliaturi runs")),
        },
        ShellCall::Collection { collection, method, args, chain } => collection_call(&database, collection, method, args, chain).await?,
    };

    result.millis = started.elapsed().as_millis() as u64;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json as value;

    fn call(json: serde_json::Value) -> ShellCall {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn statements_are_read_from_the_frontend() {
        let find = call(value!({ "target": "collection", "collection": "orders", "method": "find", "args": [{ "a": 1 }], "chain": [{ "method": "limit", "args": [5] }] }));
        assert!(matches!(find, ShellCall::Collection { ref method, ref chain, .. } if method == "find" && chain.len() == 1));
        assert!(matches!(call(value!({ "target": "databases" })), ShellCall::Databases));
        assert!(matches!(call(value!({ "target": "database", "method": "getCollectionNames" })), ShellCall::Database { .. }));
    }

    #[test]
    fn writes_are_told_from_reads() {
        let on = |method: &str, args: serde_json::Value| writes(&call(value!({ "target": "collection", "collection": "c", "method": method, "args": args }))).unwrap();

        assert!(!on("find", value!([])));
        assert!(!on("countDocuments", value!([])));
        assert!(!on("aggregate", value!([[{ "$match": {} }]])));
        assert!(on("aggregate", value!([[{ "$match": {} }, { "$out": "x" }]])));
        assert!(on("updateMany", value!([{}, { "$set": { "a": 1 } }])));
        assert!(on("deleteOne", value!([{}])));
        assert!(on("drop", value!([])));

        let command = |command: serde_json::Value| writes(&call(value!({ "target": "database", "method": "runCommand", "args": [command] }))).unwrap();
        assert!(!command(value!({ "ping": 1 })));
        assert!(!command(value!({ "aggregate": "c", "pipeline": [{ "$match": {} }], "cursor": {} })));
        assert!(command(value!({ "aggregate": "c", "pipeline": [{ "$merge": "y" }], "cursor": {} })));
        assert!(command(value!({ "dropDatabase": 1 })));
        assert!(command(value!({ "shutdown": 1 })));
        assert!(!writes(&ShellCall::Databases).unwrap());
    }
}
