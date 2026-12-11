use mongodb::bson::{doc, Bson, Document};
use serde::Serialize;
use tauri::State;

use crate::{client_for, indexes::as_number, server_errors, AppState};

// A command shown longer than this is cut, so that a large insert doesn't flood the window.
const MAX_COMMAND_CHARS: usize = 4000;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    done: u64,
    total: u64,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    // What killOp takes to stop it: a number, or "shard:number" through a mongos.
    opid: serde_json::Value,
    // "query", "insert", "update", "remove", "getmore", "command"…
    op: String,
    // "database.collection", or "database.$cmd" for a command.
    ns: String,
    // The command it runs, in relaxed Extended JSON, cut when long.
    command: Option<String>,
    // The name of the command, e.g. "aggregate" or "createIndexes".
    command_name: Option<String>,
    seconds: f64,
    // How it reads, e.g. "COLLSCAN" or "IXSCAN { status: 1 }".
    plan_summary: Option<String>,
    client: Option<String>,
    app_name: Option<String>,
    user: Option<String>,
    // The server's own description of the thread, e.g. "conn42" or "TTLMonitor".
    description: Option<String>,
    // For index builds and other long work that reports how far it is.
    progress: Option<Progress>,
    message: Option<String>,
    waiting_for_lock: bool,
    kill_pending: bool,
    // Run by the server itself rather than by a client.
    internal: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Operations {
    operations: Vec<Operation>,
    // True when the server only showed this connection's user's own operations.
    own_only: bool,
}

fn text(document: &Document, key: &str) -> Option<String> {
    document.get_str(key).ok().map(str::to_string).filter(|value| !value.is_empty())
}

pub fn operation_from(entry: &Document) -> Option<Operation> {
    let opid = entry.get("opid")?.clone();
    let command = entry.get_document("command").ok();
    let description = text(entry, "desc");

    let seconds = entry
        .get("microsecs_running")
        .and_then(as_number)
        .map(|micros| micros / 1_000_000.0)
        .or_else(|| entry.get("secs_running").and_then(as_number))
        .unwrap_or(0.0);

    let command_text = command.map(|command| {
        let mut shown = command.clone();
        // Added by drivers to every command; they say nothing about what it does.
        for noise in ["lsid", "$db", "$clusterTime", "$readPreference", "txnNumber", "autocommit", "$audit", "$client"] {
            shown.remove(noise);
        }
        let mut text = Bson::Document(shown).into_relaxed_extjson().to_string();
        if text.chars().count() > MAX_COMMAND_CHARS {
            text = text.chars().take(MAX_COMMAND_CHARS).collect::<String>() + "…";
        }
        text
    });

    let progress = entry.get_document("progress").ok().and_then(|progress| {
        Some(Progress {
            done: progress.get("done").and_then(as_number)? as u64,
            total: progress.get("total").and_then(as_number)? as u64,
        })
    });

    let user = entry.get_array("effectiveUsers").ok().and_then(|users| {
        let user = users.first()?.as_document()?;
        Some(format!("{}@{}", user.get_str("user").ok()?, user.get_str("db").ok()?))
    });

    Some(Operation {
        opid: opid.into_relaxed_extjson(),
        op: text(entry, "op").unwrap_or_else(|| "none".to_string()),
        ns: text(entry, "ns").unwrap_or_default(),
        command_name: command.and_then(|command| command.keys().next().cloned()),
        command: command_text,
        seconds,
        plan_summary: text(entry, "planSummary"),
        client: text(entry, "client").or_else(|| text(entry, "client_s")),
        app_name: text(entry, "appName"),
        user,
        internal: !description.as_deref().is_some_and(|description| description.starts_with("conn")) && entry.get("client").is_none(),
        description,
        progress,
        message: text(entry, "msg"),
        waiting_for_lock: entry.get_bool("waitingForLock").unwrap_or(false),
        kill_pending: entry.get_bool("killPending").unwrap_or(false),
    })
}

// The operation that lists the others shows up among them: it is left out.
fn is_this_listing(entry: &Document) -> bool {
    entry
        .get_document("command")
        .ok()
        .and_then(|command| command.get_array("pipeline").ok())
        .is_some_and(|pipeline| {
            pipeline.iter().any(|stage| stage.as_document().is_some_and(|stage| stage.contains_key("$currentOp")))
        })
}

pub fn operations_from(entries: &[Document]) -> Vec<Operation> {
    let mut operations: Vec<Operation> =
        entries.iter().filter(|entry| !is_this_listing(entry)).filter_map(operation_from).collect();
    // The longest running first: those are the ones worth a look.
    operations.sort_by(|a, b| b.seconds.total_cmp(&a.seconds));
    operations
}

async fn current(client: &mongodb::Client, all_users: bool) -> Result<Vec<Document>, mongodb::error::Error> {
    let mut cursor = client
        .database("admin")
        .aggregate([doc! { "$currentOp": { "allUsers": all_users, "idleConnections": false, "localOps": false } }])
        .await?;
    let mut entries = Vec::new();

    while cursor.advance().await? {
        entries.push(cursor.deserialize_current()?);
    }

    Ok(entries)
}

#[tauri::command]
pub async fn current_operations(state: State<'_, AppState>, connection_id: String) -> Result<Operations, String> {
    let client = client_for(&state, &connection_id)?;

    match current(&client, true).await {
        Ok(entries) => Ok(Operations { operations: operations_from(&entries), own_only: false }),
        // Without the right to see everyone's, a user may still see their own.
        Err(_) => current(&client, false)
            .await
            .map(|entries| Operations { operations: operations_from(&entries), own_only: true })
            .map_err(|error| server_errors::describe("list the operations in progress", &error)),
    }
}

// Asks the server to stop an operation. It stops at its next chance to, which may take a moment.
#[tauri::command]
pub async fn kill_operation(state: State<'_, AppState>, connection_id: String, opid: serde_json::Value) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let opid = Bson::try_from(opid).map_err(|error| format!("Not an operation: {error}"))?;
    client_for(&state, &connection_id)?
        .database("admin")
        .run_command(doc! { "killOp": 1, "op": opid })
        .await
        .map_err(|error| server_errors::describe("stop the operation", &error))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_operation_is_read_with_what_explains_it() {
        let entry = doc! {
            "opid": 42, "op": "command", "ns": "shop.orders", "desc": "conn7", "client": "127.0.0.1:5000",
            "appName": "MongoDB Compass", "microsecs_running": 2_500_000_i64, "planSummary": "COLLSCAN",
            "command": { "aggregate": "orders", "pipeline": [{ "$match": { "status": "new" } }], "lsid": { "id": 1 }, "$db": "shop" },
            "effectiveUsers": [{ "user": "ada", "db": "admin" }], "waitingForLock": false,
        };
        let operation = operation_from(&entry).unwrap();

        assert_eq!(operation.opid, serde_json::json!(42));
        assert_eq!(operation.seconds, 2.5);
        assert_eq!(operation.command_name.as_deref(), Some("aggregate"));
        assert_eq!(operation.plan_summary.as_deref(), Some("COLLSCAN"));
        assert_eq!(operation.user.as_deref(), Some("ada@admin"));
        assert!(!operation.internal);
        let command = operation.command.unwrap();
        assert!(command.contains(r#""status":"new""#));
        assert!(!command.contains("lsid") && !command.contains("$db"));
    }

    #[test]
    fn index_builds_report_progress_and_server_threads_are_internal() {
        let build = doc! { "opid": "shard01:9", "op": "command", "desc": "IndexBuildsCoordinatorMongod-3", "secs_running": 12,
            "progress": { "done": 450, "total": 1000 }, "msg": "Index Build: scanning collection" };
        let operation = operation_from(&build).unwrap();

        assert_eq!(operation.opid, serde_json::json!("shard01:9"));
        assert_eq!(operation.progress, Some(Progress { done: 450, total: 1000 }));
        assert_eq!(operation.seconds, 12.0);
        assert!(operation.internal);
        assert!(operation_from(&doc! { "op": "none" }).is_none());
    }

    #[test]
    fn the_listing_itself_is_left_out_and_the_longest_come_first() {
        let entries = [
            doc! { "opid": 1, "secs_running": 1, "desc": "conn1", "client": "a" },
            doc! { "opid": 2, "secs_running": 9, "desc": "conn2", "client": "a" },
            doc! { "opid": 3, "desc": "conn3", "client": "a", "command": { "aggregate": 1, "pipeline": [{ "$currentOp": {} }] } },
        ];

        let operations = operations_from(&entries);
        assert_eq!(operations.iter().map(|operation| operation.opid.clone()).collect::<Vec<_>>(), [serde_json::json!(2), serde_json::json!(1)]);
    }

    #[test]
    fn long_commands_are_cut() {
        let big = "x".repeat(MAX_COMMAND_CHARS * 2);
        let operation = operation_from(&doc! { "opid": 1, "command": { "insert": "a", "documents": [{ "s": big }] } }).unwrap();

        assert!(operation.command.unwrap().ends_with('…'));
    }
}
