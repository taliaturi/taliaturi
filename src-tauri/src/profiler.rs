use mongodb::bson::{doc, Bson, Document};
use serde::Serialize;
use tauri::State;

use crate::{client_for, indexes::as_number, server_errors, AppState};

// The database profiler: whether it records, from how many milliseconds, and the operations it
// recorded in system.profile, newest first.

const MAX_ENTRIES: i64 = 500;
// A command kept longer than this is cut, so that a large insert doesn't flood the window.
const MAX_COMMAND_CHARS: usize = 2000;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfilerSettings {
    // 0 off, 1 the operations slower than slowms, 2 every operation.
    level: i64,
    slowms: i64,
    sample_rate: f64,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfiledOperation {
    at: i64,
    // "query", "insert", "update", "remove", "getmore", "command"
    op: String,
    ns: String,
    command_name: Option<String>,
    millis: f64,
    plan_summary: Option<String>,
    docs_examined: Option<f64>,
    keys_examined: Option<f64>,
    returned: Option<f64>,
    // The filter, sort and pipeline it ran with, in canonical Extended JSON, when it had them.
    filter: Option<serde_json::Value>,
    sort: Option<serde_json::Value>,
    pipeline: Option<serde_json::Value>,
    // The whole command in relaxed Extended JSON, cut when long.
    command: Option<String>,
    app_name: Option<String>,
    client: Option<String>,
    user: Option<String>,
}

fn json(value: &Bson) -> serde_json::Value {
    value.clone().into_canonical_extjson()
}

pub fn profiled_from(entry: &Document) -> Option<ProfiledOperation> {
    let command = entry.get_document("command").ok();
    let text = |document: &Document, key: &str| document.get_str(key).ok().map(str::to_string).filter(|value| !value.is_empty());
    let number = |key: &str| entry.get(key).and_then(as_number);

    // find: filter; update and delete: q; count and distinct: query; aggregate: its first $match.
    let pipeline = command.and_then(|command| command.get_array("pipeline").ok());
    let filter = command
        .and_then(|command| ["filter", "q", "query"].iter().find_map(|key| command.get_document(key).ok()))
        .cloned()
        .or_else(|| {
            pipeline
                .and_then(|stages| stages.first())
                .and_then(Bson::as_document)
                .and_then(|stage| stage.get_document("$match").ok())
                .cloned()
        });

    let command_text = command.map(|command| {
        let mut shown = command.clone();
        for noise in ["lsid", "$db", "$clusterTime", "$readPreference", "txnNumber", "$audit", "$client"] {
            shown.remove(noise);
        }
        let text = Bson::Document(shown).into_relaxed_extjson().to_string();
        if text.chars().count() > MAX_COMMAND_CHARS {
            text.chars().take(MAX_COMMAND_CHARS).collect::<String>() + "…"
        } else {
            text
        }
    });

    Some(ProfiledOperation {
        at: entry.get_datetime("ts").ok()?.timestamp_millis(),
        op: text(entry, "op")?,
        ns: text(entry, "ns").unwrap_or_default(),
        command_name: command.and_then(|command| command.keys().next().cloned()),
        millis: number("millis").unwrap_or(0.0),
        plan_summary: text(entry, "planSummary"),
        docs_examined: number("docsExamined"),
        keys_examined: number("keysExamined"),
        returned: number("nreturned"),
        filter: filter.map(|filter| json(&Bson::Document(filter))),
        sort: command.and_then(|command| command.get_document("sort").ok()).map(|sort| json(&Bson::Document(sort.clone()))),
        pipeline: pipeline.map(|stages| json(&Bson::Array(stages.clone()))),
        command: command_text,
        app_name: text(entry, "appName"),
        client: text(entry, "client"),
        user: text(entry, "user"),
    })
}

#[tauri::command]
pub async fn profiler_settings(state: State<'_, AppState>, connection_id: String, database_name: String) -> Result<ProfilerSettings, String> {
    let reply = client_for(&state, &connection_id)?
        .database(&database_name)
        .run_command(doc! { "profile": -1 })
        .await
        .map_err(|error| server_errors::describe("read the profiler's settings", &error))?;

    Ok(ProfilerSettings {
        level: reply.get("was").and_then(as_number).unwrap_or(0.0) as i64,
        slowms: reply.get("slowms").and_then(as_number).unwrap_or(100.0) as i64,
        sample_rate: reply.get("sampleRate").and_then(as_number).unwrap_or(1.0),
    })
}

// Turns the profiler on or off. It changes how the server works, so a locked production connection refuses it.
#[tauri::command]
pub async fn set_profiler(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    level: i64,
    slowms: i64,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;
    if !(0..=2).contains(&level) {
        return Err("The profiler's level is 0, 1 or 2".to_string());
    }
    if slowms < 0 {
        return Err("The threshold is a number of milliseconds, 0 or more".to_string());
    }

    client_for(&state, &connection_id)?
        .database(&database_name)
        .run_command(doc! { "profile": level, "slowms": slowms })
        .await
        .map_err(|error| server_errors::describe("change the profiler", &error))?;
    Ok(())
}

// The operations the profiler recorded, newest first, at least `min_millis` long.
#[tauri::command]
pub async fn profiled_operations(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    min_millis: Option<f64>,
) -> Result<Vec<ProfiledOperation>, String> {
    let collection = client_for(&state, &connection_id)?.database(&database_name).collection::<Document>("system.profile");
    // Reading the profile is itself profiled when every operation is: those reads are not the application's.
    let mut filter = doc! { "ns": { "$ne": format!("{database_name}.system.profile") } };
    if let Some(min) = min_millis.filter(|min| *min > 0.0) {
        filter.insert("millis", doc! { "$gte": min });
    }

    let mut cursor = collection
        .find(filter)
        .sort(doc! { "$natural": -1 })
        .limit(MAX_ENTRIES)
        .await
        .map_err(|error| server_errors::describe("read the profiled operations", &error))?;

    let mut operations = Vec::new();
    while cursor.advance().await.map_err(|error| server_errors::describe("read the profiled operations", &error))? {
        let entry: Document = cursor.deserialize_current().map_err(|error| error.to_string())?;
        operations.extend(profiled_from(&entry));
    }
    Ok(operations)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::DateTime;

    #[test]
    fn profiled_entries_are_read() {
        let find = profiled_from(&doc! {
            "op": "query", "ns": "shop.orders", "ts": DateTime::from_millis(9),
            "command": { "find": "orders", "filter": { "status": "paid" }, "sort": { "at": -1 }, "lsid": { "id": 1 }, "$db": "shop" },
            "millis": 120, "planSummary": "COLLSCAN", "docsExamined": 5000, "keysExamined": 0, "nreturned": 10, "appName": "app",
        })
        .unwrap();
        assert_eq!((find.op.as_str(), find.command_name.as_deref(), find.millis), ("query", Some("find"), 120.0));
        assert_eq!(find.filter, Some(serde_json::json!({ "status": "paid" })));
        assert_eq!(find.sort, Some(serde_json::json!({ "at": { "$numberInt": "-1" } })));
        assert_eq!(find.command.as_deref(), Some(r#"{"find":"orders","filter":{"status":"paid"},"sort":{"at":-1}}"#));
        assert_eq!((find.docs_examined, find.returned), (Some(5000.0), Some(10.0)));

        let update = profiled_from(&doc! { "op": "update", "ns": "shop.orders", "ts": DateTime::from_millis(1), "command": { "q": { "_id": 1 }, "u": { "$set": { "a": 1 } } }, "millis": 3 }).unwrap();
        assert_eq!(update.filter, Some(serde_json::json!({ "_id": { "$numberInt": "1" } })));

        let aggregate = profiled_from(&doc! { "op": "command", "ns": "shop.orders", "ts": DateTime::from_millis(1), "command": { "aggregate": "orders", "pipeline": [{ "$match": { "a": 2 } }, { "$count": "n" }] } }).unwrap();
        assert_eq!(aggregate.filter, Some(serde_json::json!({ "a": { "$numberInt": "2" } })));
        assert!(aggregate.pipeline.is_some());

        assert!(profiled_from(&doc! { "op": "query" }).is_none());
    }
}
