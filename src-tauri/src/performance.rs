use mongodb::bson::{doc, Document};
use serde::Serialize;
use tauri::State;

use crate::{client_for, indexes::as_number, server_errors, AppState};

// What the server has counted since it started, read again every second by the frontend, which
// turns the differences into rates.

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opcounters {
    insert: f64,
    query: f64,
    update: f64,
    delete: f64,
    getmore: f64,
    command: f64,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamespaceTime {
    ns: String,
    // Microseconds spent on it since the server started, reading and writing.
    read_micros: f64,
    write_micros: f64,
    // Operations on it since the server started.
    count: f64,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerMetrics {
    // When the server took them, in milliseconds since the epoch.
    at: i64,
    // Seconds since the server started: smaller than before means it restarted.
    uptime: f64,
    opcounters: Opcounters,
    connections: f64,
    available_connections: Option<f64>,
    // Megabytes.
    resident_memory: Option<f64>,
    virtual_memory: Option<f64>,
    // Bytes since the server started.
    bytes_in: f64,
    bytes_out: f64,
    // From the top command, which only a mongod answers and only for users allowed to run it.
    namespaces: Option<Vec<NamespaceTime>>,
}

fn number(document: &Document, key: &str) -> Option<f64> {
    document.get(key).and_then(as_number)
}

pub fn metrics_from(status: &Document, top: Option<&Document>) -> ServerMetrics {
    let section = |key: &str| status.get_document(key).ok();
    let counters = section("opcounters");
    let counter = |key: &str| counters.and_then(|counters| number(counters, key)).unwrap_or(0.0);

    ServerMetrics {
        at: status.get_datetime("localTime").map(|time| time.timestamp_millis()).unwrap_or_default(),
        uptime: number(status, "uptime").unwrap_or(0.0),
        opcounters: Opcounters {
            insert: counter("insert"),
            query: counter("query"),
            update: counter("update"),
            delete: counter("delete"),
            getmore: counter("getmore"),
            command: counter("command"),
        },
        connections: section("connections").and_then(|connections| number(connections, "current")).unwrap_or(0.0),
        available_connections: section("connections").and_then(|connections| number(connections, "available")),
        resident_memory: section("mem").and_then(|memory| number(memory, "resident")),
        virtual_memory: section("mem").and_then(|memory| number(memory, "virtual")),
        bytes_in: section("network").and_then(|network| number(network, "bytesIn")).unwrap_or(0.0),
        bytes_out: section("network").and_then(|network| number(network, "bytesOut")).unwrap_or(0.0),
        namespaces: top.and_then(|top| top.get_document("totals").ok()).map(namespaces_from),
    }
}

fn namespaces_from(totals: &Document) -> Vec<NamespaceTime> {
    totals
        .iter()
        .filter_map(|(ns, entry)| {
            let entry = entry.as_document()?;
            // "note" explains the units; the server's own collections are not what is looked for.
            let (database, _) = ns.split_once('.')?;
            if matches!(database, "admin" | "local" | "config") {
                return None;
            }
            let part = |key: &str, field: &str| entry.get_document(key).ok().and_then(|part| number(part, field)).unwrap_or(0.0);
            Some(NamespaceTime {
                ns: ns.clone(),
                read_micros: part("readLock", "time"),
                write_micros: part("writeLock", "time"),
                count: part("total", "count"),
            })
        })
        .collect()
}

#[tauri::command]
pub async fn server_metrics(state: State<'_, AppState>, connection_id: String) -> Result<ServerMetrics, String> {
    let admin = client_for(&state, &connection_id)?.database("admin");
    // Leaving out "metrics" would be lighter, but on MongoDB 8.0 it takes "mem" with it.
    let status = admin
        .run_command(doc! { "serverStatus": 1, "repl": 0, "locks": 0, "wiredTiger": 0, "transactions": 0 })
        .await
        .map_err(|error| server_errors::describe("read the server's status", &error))?;
    // Without top, the charts still show; only the busiest collections are missing.
    let top = admin.run_command(doc! { "top": 1 }).await.ok();

    Ok(metrics_from(&status, top.as_ref()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::DateTime;

    #[test]
    fn counters_are_read_from_the_server_status_and_top() {
        let status = doc! {
            "localTime": DateTime::from_millis(5000),
            "uptime": 120.0,
            "opcounters": { "insert": 3_i64, "query": 10, "update": 2, "delete": 1, "getmore": 0, "command": 40 },
            "connections": { "current": 7, "available": 800 },
            "mem": { "resident": 120, "virtual": 2048 },
            "network": { "bytesIn": 1000_i64, "bytesOut": 5000_i64 },
        };
        let top = doc! { "totals": {
            "note": "all times in microseconds",
            "shop.orders": { "total": { "time": 30, "count": 4 }, "readLock": { "time": 20, "count": 3 }, "writeLock": { "time": 10, "count": 1 } },
            "admin.system.users": { "total": { "time": 1, "count": 1 } },
        } };

        let metrics = metrics_from(&status, Some(&top));
        assert_eq!((metrics.at, metrics.uptime, metrics.connections), (5000, 120.0, 7.0));
        assert_eq!(metrics.opcounters.insert, 3.0);
        assert_eq!((metrics.resident_memory, metrics.bytes_out), (Some(120.0), 5000.0));
        assert_eq!(
            metrics.namespaces,
            Some(vec![NamespaceTime { ns: "shop.orders".into(), read_micros: 20.0, write_micros: 10.0, count: 4.0 }])
        );
        assert_eq!(metrics_from(&doc! {}, None).namespaces, None);
    }
}
