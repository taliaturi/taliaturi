use mongodb::{
    bson::{doc, Bson, Document},
    Database,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{client_for, server_errors, AppState};

// Offered when the server won't list its roles: the ones every database has.
const BASIC_ROLES: [&str; 5] = ["read", "readWrite", "dbAdmin", "dbOwner", "userAdmin"];

// Well-known roles first, from the narrowest to the broadest; anything else follows alphabetically.
const ROLE_ORDER: [&str; 16] = [
    "read",
    "readWrite",
    "dbAdmin",
    "userAdmin",
    "dbOwner",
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
];

// A role granted on a database, which is not necessarily the one the user belongs to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RoleRef {
    role: String,
    db: String,
}

impl RoleRef {
    pub fn new(role: &str, db: &str) -> Self {
        Self { role: role.to_string(), db: db.to_string() }
    }

    pub fn role(&self) -> &str {
        &self.role
    }

    pub fn db(&self) -> &str {
        &self.db
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserInfo {
    name: String,
    roles: Vec<RoleRef>,
    // True for the user this connection is authenticated as.
    is_current: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsersOverview {
    users: Vec<UserInfo>,
    // Names of the roles that can be granted on this database.
    available_roles: Vec<String>,
}

fn role_from_bson(role: &Bson) -> Option<RoleRef> {
    let role = role.as_document()?;

    Some(RoleRef { role: role.get_str("role").ok()?.to_string(), db: role.get_str("db").ok()?.to_string() })
}

// Reads the reply of usersInfo. `current` holds the (user, db) pairs this connection is authenticated as.
fn users_from_reply(reply: &Document, current: &[(String, String)]) -> Vec<UserInfo> {
    let mut users: Vec<UserInfo> = reply
        .get_array("users")
        .map(|users| {
            users
                .iter()
                .filter_map(|user| {
                    let user = user.as_document()?;
                    let name = user.get_str("user").ok()?;
                    let database = user.get_str("db").unwrap_or_default();

                    Some(UserInfo {
                        name: name.to_string(),
                        roles: user
                            .get_array("roles")
                            .map(|roles| roles.iter().filter_map(role_from_bson).collect())
                            .unwrap_or_default(),
                        is_current: current.iter().any(|(user, db)| user == name && db == database),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    users.sort_by_key(|user| user.name.to_lowercase());
    users
}

pub(crate) fn authenticated_users(reply: &Document) -> Vec<(String, String)> {
    reply
        .get_document("authInfo")
        .and_then(|info| info.get_array("authenticatedUsers"))
        .map(|users| {
            users
                .iter()
                .filter_map(|user| {
                    let user = user.as_document()?;
                    Some((user.get_str("user").ok()?.to_string(), user.get_str("db").ok()?.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

// Role names of a rolesInfo reply that belong to `database_name`, in a helpful order.
fn roles_from_reply(reply: &Document, database_name: &str) -> Vec<String> {
    let mut roles: Vec<String> = reply
        .get_array("roles")
        .map(|roles| {
            roles
                .iter()
                .filter_map(role_from_bson)
                // Names starting with "__" are internal to the server.
                .filter(|role| role.db == database_name && !role.role.starts_with("__"))
                .map(|role| role.role)
                .collect()
        })
        .unwrap_or_default();

    let rank = |role: &String| ROLE_ORDER.iter().position(|known| known == role).unwrap_or(ROLE_ORDER.len());

    roles.sort_by(|a, b| rank(a).cmp(&rank(b)).then_with(|| a.to_lowercase().cmp(&b.to_lowercase())));
    roles.dedup();
    roles
}

fn roles_to_bson(roles: &[RoleRef]) -> Result<Vec<Document>, String> {
    if roles.is_empty() {
        return Err("Choose at least one role".to_string());
    }

    roles
        .iter()
        .map(|role| {
            if role.role.trim().is_empty() || role.db.trim().is_empty() {
                return Err("A role needs a name and a database".to_string());
            }

            Ok(doc! { "role": &role.role, "db": &role.db })
        })
        .collect()
}

fn validate_user_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Enter a user name".to_string());
    }

    if name != name.trim() {
        return Err("A user name can't start or end with a space".to_string());
    }

    Ok(())
}

fn validate_password(password: &str) -> Result<(), String> {
    if password.is_empty() {
        return Err("Enter a password".to_string());
    }

    Ok(())
}

fn database_for(state: &State<AppState>, connection_id: &str, database_name: &str) -> Result<Database, String> {
    Ok(client_for(state, connection_id)?.database(database_name))
}

#[tauri::command]
pub async fn list_users(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
) -> Result<UsersOverview, String> {
    let database = database_for(&state, &connection_id, &database_name)?;

    let reply = database
        .run_command(doc! { "usersInfo": 1 })
        .await
        .map_err(|error| server_errors::describe("list users", &error))?;

    // Best effort from here on: knowing who we are and which roles exist only makes the list more helpful.
    let current = match database.run_command(doc! { "connectionStatus": 1 }).await {
        Ok(status) => authenticated_users(&status),
        Err(_) => Vec::new(),
    };

    let available_roles = match database
        .run_command(doc! { "rolesInfo": 1, "showBuiltinRoles": true })
        .await
    {
        Ok(roles) => roles_from_reply(&roles, &database_name),
        Err(_) => Vec::new(),
    };

    Ok(UsersOverview {
        users: users_from_reply(&reply, &current),
        available_roles: if available_roles.is_empty() {
            BASIC_ROLES.iter().map(|role| role.to_string()).collect()
        } else {
            available_roles
        },
    })
}

#[tauri::command]
pub async fn create_user(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    name: String,
    password: String,
    roles: Vec<RoleRef>,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    validate_user_name(&name)?;
    validate_password(&password)?;

    let roles = roles_to_bson(&roles)?;

    database_for(&state, &connection_id, &database_name)?
        .run_command(doc! { "createUser": &name, "pwd": &password, "roles": roles })
        .await
        .map_err(|error| server_errors::describe("create user", &error))?;

    Ok(())
}

// Replaces the roles of a user with the given ones.
#[tauri::command]
pub async fn update_user_roles(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    name: String,
    roles: Vec<RoleRef>,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let roles = roles_to_bson(&roles)?;

    database_for(&state, &connection_id, &database_name)?
        .run_command(doc! { "updateUser": &name, "roles": roles })
        .await
        .map_err(|error| server_errors::describe("update user", &error))?;

    Ok(())
}

// Sets a new password for a user, leaving the roles as they are.
#[tauri::command]
pub async fn change_user_password(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    name: String,
    password: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    validate_password(&password)?;

    database_for(&state, &connection_id, &database_name)?
        .run_command(doc! { "updateUser": &name, "pwd": &password })
        .await
        .map_err(|error| server_errors::describe("change the password", &error))?;

    Ok(())
}

#[tauri::command]
pub async fn drop_user(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    name: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    database_for(&state, &connection_id, &database_name)?
        .run_command(doc! { "dropUser": &name })
        .await
        .map_err(|error| server_errors::describe("delete user", &error))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn role(role: &str, db: &str) -> RoleRef {
        RoleRef { role: role.to_string(), db: db.to_string() }
    }

    #[test]
    fn reads_users_sorted_with_their_roles() {
        let reply = doc! {
            "users": [
                { "user": "reporting", "db": "shop", "roles": [{ "role": "read", "db": "shop" }] },
                { "user": "Admin", "db": "shop", "roles": [{ "role": "dbOwner", "db": "shop" }, { "role": "read", "db": "crm" }] },
                { "user": "bare", "db": "shop" },
                { "db": "shop", "roles": [] },
            ],
            "ok": 1.0,
        };

        let users = users_from_reply(&reply, &[("Admin".to_string(), "shop".to_string())]);

        assert_eq!(
            users,
            vec![
                UserInfo { name: "Admin".into(), roles: vec![role("dbOwner", "shop"), role("read", "crm")], is_current: true },
                UserInfo { name: "bare".into(), roles: vec![], is_current: false },
                UserInfo { name: "reporting".into(), roles: vec![role("read", "shop")], is_current: false },
            ]
        );
    }

    #[test]
    fn the_current_user_must_match_on_database_too() {
        let reply = doc! { "users": [{ "user": "ada", "db": "shop", "roles": [] }] };

        assert!(!users_from_reply(&reply, &[("ada".to_string(), "admin".to_string())])[0].is_current);
        assert!(users_from_reply(&doc! {}, &[]).is_empty());
    }

    #[test]
    fn reads_the_authenticated_users() {
        let status = doc! {
            "authInfo": { "authenticatedUsers": [{ "user": "ada", "db": "admin" }], "authenticatedUserRoles": [] },
        };

        assert_eq!(authenticated_users(&status), vec![("ada".to_string(), "admin".to_string())]);
        assert!(authenticated_users(&doc! {}).is_empty());
    }

    #[test]
    fn lists_grantable_roles_in_a_helpful_order() {
        let reply = doc! {
            "roles": [
                { "role": "dbOwner", "db": "shop" },
                { "role": "zeta_custom", "db": "shop" },
                { "role": "readWrite", "db": "shop" },
                { "role": "__system", "db": "shop" },
                { "role": "read", "db": "shop" },
                { "role": "Auditors", "db": "shop" },
                { "role": "read", "db": "other" },
            ],
        };

        assert_eq!(roles_from_reply(&reply, "shop"), ["read", "readWrite", "dbOwner", "Auditors", "zeta_custom"]);
        assert!(roles_from_reply(&doc! {}, "shop").is_empty());
    }

    #[test]
    fn roles_are_checked_before_being_sent() {
        assert_eq!(
            roles_to_bson(&[role("read", "shop"), role("readWrite", "crm")]).unwrap(),
            vec![doc! { "role": "read", "db": "shop" }, doc! { "role": "readWrite", "db": "crm" }]
        );
        assert!(roles_to_bson(&[]).is_err());
        assert!(roles_to_bson(&[role("", "shop")]).is_err());
        assert!(roles_to_bson(&[role("read", " ")]).is_err());
    }

    #[test]
    fn passwords_must_not_be_empty() {
        assert!(validate_password("s3cret").is_ok());
        assert!(validate_password(" ").is_ok());
        assert!(validate_password("").is_err());
    }

    #[test]
    fn user_names_are_checked() {
        assert!(validate_user_name("ada").is_ok());
        assert!(validate_user_name("ada lovelace").is_ok());
        assert!(validate_user_name("").is_err());
        assert!(validate_user_name(" ada").is_err());
        assert!(validate_user_name("ada ").is_err());
    }
}
