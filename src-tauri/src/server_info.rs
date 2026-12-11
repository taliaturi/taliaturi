use mongodb::bson::{doc, Document};
use serde::Serialize;
use tauri::State;

use crate::{client_for, server_errors, AppState};

// What the status bar says about the server a tab is on.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    // "7.0.4"; None when the server won't say.
    version: Option<String>,
    // "Standalone", "Replica set rs0" or "Sharded cluster".
    topology: String,
}

// Reads the kind of server from its answer to `hello`.
pub fn topology_of(hello: &Document) -> String {
    if hello.get_str("msg").ok() == Some("isdbgrid") {
        return "Sharded cluster".to_string();
    }
    match hello.get_str("setName") {
        Ok(name) => format!("Replica set {name}"),
        Err(_) => "Standalone".to_string(),
    }
}

#[tauri::command]
pub async fn server_info(state: State<'_, AppState>, connection_id: String) -> Result<ServerInfo, String> {
    let admin = client_for(&state, &connection_id)?.database("admin");

    let hello = admin
        .run_command(doc! { "hello": 1 })
        .await
        .map_err(|error| server_errors::describe("ask the server what it is", &error))?;
    // Some hosted servers refuse buildInfo to restricted users; the version is then left out.
    let version = admin
        .run_command(doc! { "buildInfo": 1 })
        .await
        .ok()
        .and_then(|info| info.get_str("version").ok().map(str::to_string));

    Ok(ServerInfo { version, topology: topology_of(&hello) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_kind_of_server_is_read_from_hello() {
        assert_eq!(topology_of(&doc! { "isWritablePrimary": true }), "Standalone");
        assert_eq!(topology_of(&doc! { "setName": "rs0", "isWritablePrimary": true }), "Replica set rs0");
        assert_eq!(topology_of(&doc! { "msg": "isdbgrid" }), "Sharded cluster");
    }
}
