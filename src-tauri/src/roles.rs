use mongodb::bson::{doc, Bson, Document};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{client_for, server_errors, users::RoleRef, AppState};

// Names of MongoDB's built-in roles, which a custom role can't take.
const BUILT_IN: [&str; 22] = [
    "read",
    "readWrite",
    "dbAdmin",
    "dbOwner",
    "userAdmin",
    "readAnyDatabase",
    "readWriteAnyDatabase",
    "dbAdminAnyDatabase",
    "userAdminAnyDatabase",
    "clusterMonitor",
    "clusterManager",
    "hostManager",
    "clusterAdmin",
    "backup",
    "restore",
    "root",
    "enableSharding",
    "directShardOperations",
    "searchCoordinator",
    "__system",
    "__queryableBackup",
    "dbOwnerAnyDatabase",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Privilege {
    // As MongoDB writes it: { db, collection } with "" for every collection, or { cluster: true }…
    resource: serde_json::Value,
    actions: Vec<String>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomRole {
    name: String,
    privileges: Vec<Privilege>,
    // Roles it inherits, with all they allow.
    roles: Vec<RoleRef>,
    // Users of this database holding it.
    users: Vec<String>,
}

fn role_ref(value: &Bson) -> Option<RoleRef> {
    let role = value.as_document()?;
    Some(RoleRef::new(role.get_str("role").ok()?, role.get_str("db").ok()?))
}

fn privilege_from(value: &Bson) -> Option<Privilege> {
    let privilege = value.as_document()?;
    Some(Privilege {
        resource: Bson::Document(privilege.get_document("resource").ok()?.clone()).into_relaxed_extjson(),
        actions: privilege
            .get_array("actions")
            .map(|actions| actions.iter().filter_map(|action| action.as_str().map(str::to_string)).collect())
            .unwrap_or_default(),
    })
}

// The custom roles of `database` in a rolesInfo reply, with the users of a usersInfo reply holding each.
pub fn roles_from_reply(roles: &Document, users: &Document, database: &str) -> Vec<CustomRole> {
    let holders: Vec<(String, Vec<RoleRef>)> = users
        .get_array("users")
        .map(|users| {
            users
                .iter()
                .filter_map(Bson::as_document)
                .filter_map(|user| {
                    let held = user.get_array("roles").map(|roles| roles.iter().filter_map(role_ref).collect()).unwrap_or_default();
                    Some((user.get_str("user").ok()?.to_string(), held))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut custom: Vec<CustomRole> = roles
        .get_array("roles")
        .map(|roles| {
            roles
                .iter()
                .filter_map(Bson::as_document)
                .filter(|role| role.get_str("db").ok() == Some(database) && role.get_bool("isBuiltin").ok() != Some(true))
                .filter_map(|role| {
                    let name = role.get_str("role").ok()?.to_string();
                    let reference = RoleRef::new(&name, database);
                    Some(CustomRole {
                        privileges: role.get_array("privileges").map(|list| list.iter().filter_map(privilege_from).collect()).unwrap_or_default(),
                        roles: role.get_array("roles").map(|list| list.iter().filter_map(role_ref).collect()).unwrap_or_default(),
                        users: holders.iter().filter(|(_, held)| held.contains(&reference)).map(|(user, _)| user.clone()).collect(),
                        name,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    custom.sort_by_key(|role| role.name.to_lowercase());
    custom
}

pub fn validate_role_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Enter a name for the role".to_string());
    }
    if name != name.trim() {
        return Err("A role name can't start or end with a space".to_string());
    }
    if name.starts_with("__") || name.contains('@') {
        return Err("A role name can't start with __ or contain @".to_string());
    }
    if BUILT_IN.iter().any(|built_in| built_in.eq_ignore_ascii_case(name)) {
        return Err(format!("{name} is the name of a role MongoDB has built in"));
    }
    Ok(())
}

// The privileges and inherited roles as createRole and updateRole take them.
pub fn role_spec(database: &str, privileges: &[Privilege], roles: &[RoleRef]) -> Result<(Vec<Document>, Vec<Document>), String> {
    if privileges.is_empty() && roles.is_empty() {
        return Err("Give the role at least one permission or one role to inherit".to_string());
    }

    let privileges = privileges
        .iter()
        .map(|privilege| {
            let resource = match Bson::try_from(privilege.resource.clone()) {
                Ok(Bson::Document(resource)) => resource,
                _ => return Err("A permission needs something it applies to".to_string()),
            };
            // A role kept on a database other than admin may only allow things on that database.
            if database != "admin" && resource.get_str("db").is_ok_and(|db| db != database) {
                return Err(format!("A role of {database} can only give permissions on {database}"));
            }
            if privilege.actions.is_empty() {
                return Err("Choose at least one thing each permission allows".to_string());
            }
            if let Some(action) = privilege.actions.iter().find(|action| action.is_empty() || !action.chars().all(|character| character.is_ascii_alphanumeric())) {
                return Err(format!("\"{action}\" is not an action MongoDB knows"));
            }
            Ok(doc! { "resource": resource, "actions": privilege.actions.clone() })
        })
        .collect::<Result<Vec<_>, _>>()?;

    let roles = roles.iter().map(|role| doc! { "role": role.role(), "db": role.db() }).collect();
    Ok((privileges, roles))
}

#[tauri::command]
pub async fn list_roles(state: State<'_, AppState>, connection_id: String, database_name: String) -> Result<Vec<CustomRole>, String> {
    let database = client_for(&state, &connection_id)?.database(&database_name);

    let roles = database
        .run_command(doc! { "rolesInfo": 1, "showPrivileges": true, "showBuiltinRoles": false })
        .await
        .map_err(|error| server_errors::describe("list the roles", &error))?;
    // Who holds each role only helps; without it the roles are still listed.
    let users = database.run_command(doc! { "usersInfo": 1 }).await.unwrap_or_default();

    Ok(roles_from_reply(&roles, &users, &database_name))
}

// Creates a role, or replaces the permissions and inherited roles of an existing one.
#[tauri::command]
pub async fn save_role(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    name: String,
    privileges: Vec<Privilege>,
    roles: Vec<RoleRef>,
    creating: bool,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    validate_role_name(&name)?;
    let (privileges, roles) = role_spec(&database_name, &privileges, &roles)?;
    let command = if creating {
        doc! { "createRole": &name, "privileges": privileges, "roles": roles }
    } else {
        doc! { "updateRole": &name, "privileges": privileges, "roles": roles }
    };

    client_for(&state, &connection_id)?
        .database(&database_name)
        .run_command(command)
        .await
        .map_err(|error| server_errors::describe(if creating { "create the role" } else { "change the role" }, &error))?;

    Ok(())
}

// Deletes a role; the users holding it lose what it allowed.
#[tauri::command]
pub async fn drop_role(state: State<'_, AppState>, connection_id: String, database_name: String, name: String) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    client_for(&state, &connection_id)?
        .database(&database_name)
        .run_command(doc! { "dropRole": &name })
        .await
        .map_err(|error| server_errors::describe("delete the role", &error))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn privilege(resource: serde_json::Value, actions: &[&str]) -> Privilege {
        Privilege { resource, actions: actions.iter().map(|action| action.to_string()).collect() }
    }

    #[test]
    fn custom_roles_are_read_with_their_holders() {
        let roles = doc! { "roles": [
            { "role": "reporter", "db": "shop", "isBuiltin": false,
              "privileges": [{ "resource": { "db": "shop", "collection": "orders" }, "actions": ["find", "collStats"] }],
              "roles": [{ "role": "read", "db": "crm" }] },
            { "role": "Auditor", "db": "shop", "isBuiltin": false, "privileges": [], "roles": [] },
            { "role": "read", "db": "shop", "isBuiltin": true, "privileges": [], "roles": [] },
            { "role": "other", "db": "crm", "isBuiltin": false, "privileges": [], "roles": [] },
        ] };
        let users = doc! { "users": [
            { "user": "ada", "db": "shop", "roles": [{ "role": "reporter", "db": "shop" }] },
            { "user": "bob", "db": "shop", "roles": [{ "role": "read", "db": "shop" }] },
        ] };

        let read = roles_from_reply(&roles, &users, "shop");

        assert_eq!(read.iter().map(|role| role.name.as_str()).collect::<Vec<_>>(), ["Auditor", "reporter"]);
        assert_eq!(read[1].privileges, [privilege(json!({ "db": "shop", "collection": "orders" }), &["find", "collStats"])]);
        assert_eq!(read[1].roles, [RoleRef::new("read", "crm")]);
        assert_eq!(read[1].users, ["ada"]);
        assert!(read[0].users.is_empty());
    }

    #[test]
    fn role_names_are_checked() {
        assert!(validate_role_name("reporter").is_ok());
        assert!(validate_role_name("").is_err());
        assert!(validate_role_name(" x").is_err());
        assert!(validate_role_name("ReadWrite").is_err());
        assert!(validate_role_name("__mine").is_err());
        assert!(validate_role_name("a@b").is_err());
    }

    #[test]
    fn roles_are_checked_before_being_sent() {
        let on_orders = privilege(json!({ "db": "shop", "collection": "orders" }), &["find", "insert"]);

        let (privileges, roles) = role_spec("shop", std::slice::from_ref(&on_orders), &[RoleRef::new("read", "shop")]).unwrap();
        assert_eq!(privileges, [doc! { "resource": { "db": "shop", "collection": "orders" }, "actions": ["find", "insert"] }]);
        assert_eq!(roles, [doc! { "role": "read", "db": "shop" }]);

        assert!(role_spec("shop", &[], &[]).is_err());
        assert!(role_spec("shop", &[privilege(json!({ "db": "crm", "collection": "" }), &["find"])], &[]).unwrap_err().contains("only give permissions on shop"));
        assert!(role_spec("admin", &[privilege(json!({ "db": "crm", "collection": "" }), &["find"])], &[]).is_ok());
        assert!(role_spec("shop", &[privilege(json!({ "db": "shop", "collection": "" }), &[])], &[]).is_err());
        assert!(role_spec("shop", &[privilege(json!({ "db": "shop", "collection": "" }), &["drop table"])], &[]).is_err());
        assert!(role_spec("shop", &[privilege(json!("orders"), &["find"])], &[]).is_err());
    }
}
