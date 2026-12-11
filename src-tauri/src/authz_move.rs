// Moving the users and user-defined roles of a database to another database name, as part of a rename.
//
// MongoDB never gives passwords back, only their hashes, and a user can only be created from a
// clear-text password. So users are recreated with the same names and roles and a new password
// supplied by whoever asked for the rename.

use mongodb::{
    bson::{doc, Bson, Document},
    Database,
};
use serde::Deserialize;

use crate::{server_errors, users::authenticated_users};

#[derive(Debug, Clone, Deserialize)]
pub struct UserPassword {
    name: String,
    password: String,
}

#[derive(Debug, Default, PartialEq)]
pub struct Plan {
    // Commands that recreate the roles, then the ones that give them the roles they inherit from.
    // Two passes, because a role can inherit from another role of the same database.
    create_roles: Vec<Document>,
    grant_roles: Vec<Document>,
    create_users: Vec<Document>,
    pub role_names: Vec<String>,
    pub user_names: Vec<String>,
    // Users left under the old name because this connection is authenticated as them.
    pub kept_users: Vec<String>,
}

// Points at the new name whatever pointed at the old one: `{ role, db }` references and
// `{ db, collection }` resources alike.
fn retarget(value: &Bson, source: &str, target: &str) -> Bson {
    match value {
        Bson::Document(document) => {
            let mut moved = document.clone();

            if document.get_str("db").ok() == Some(source) {
                moved.insert("db", target);
            }

            Bson::Document(moved)
        }
        other => other.clone(),
    }
}

fn retarget_all(values: Option<&Vec<Bson>>, source: &str, target: &str) -> Vec<Bson> {
    values
        .map(|values| values.iter().map(|value| retarget(value, source, target)).collect())
        .unwrap_or_default()
}

fn retarget_privileges(privileges: Option<&Vec<Bson>>, source: &str, target: &str) -> Vec<Bson> {
    privileges
        .map(|privileges| {
            privileges
                .iter()
                .map(|privilege| match privilege {
                    Bson::Document(privilege) => {
                        let mut moved = privilege.clone();

                        if let Some(resource) = privilege.get("resource") {
                            moved.insert("resource", retarget(resource, source, target));
                        }

                        Bson::Document(moved)
                    }
                    other => other.clone(),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn copy_if_present(from: &Document, to: &mut Document, key: &str) {
    match from.get(key) {
        Some(Bson::Array(values)) if values.is_empty() => {}
        Some(Bson::Null) | None => {}
        Some(value) => {
            to.insert(key, value.clone());
        }
    }
}

// Builds what has to be run on the new database, from the replies of usersInfo and of
// rolesInfo (with privileges, user-defined roles only) on the old one.
pub fn plan(
    users_reply: &Document,
    roles_reply: &Document,
    // The (user, db) pairs this connection is authenticated as.
    current: &[(String, String)],
    passwords: &[UserPassword],
    source: &str,
    target: &str,
) -> Result<Plan, String> {
    let mut plan = Plan::default();

    for role in roles_reply.get_array("roles").into_iter().flatten().filter_map(Bson::as_document) {
        let (Ok(name), Ok(database)) = (role.get_str("role"), role.get_str("db")) else {
            continue;
        };

        if database != source || role.get_bool("isBuiltin").unwrap_or(false) {
            continue;
        }

        let mut create = doc! {
            "createRole": name,
            "privileges": retarget_privileges(role.get_array("privileges").ok(), source, target),
            "roles": [],
        };
        copy_if_present(role, &mut create, "authenticationRestrictions");
        plan.create_roles.push(create);

        let inherited = retarget_all(role.get_array("roles").ok(), source, target);

        if !inherited.is_empty() {
            plan.grant_roles.push(doc! { "updateRole": name, "roles": inherited });
        }

        plan.role_names.push(name.to_string());
    }

    let mut missing = Vec::new();

    for user in users_reply.get_array("users").into_iter().flatten().filter_map(Bson::as_document) {
        let Ok(name) = user.get_str("user") else {
            continue;
        };

        // Moving the user this connection runs as would cut it off in the middle of the rename.
        if current.iter().any(|(user, database)| user == name && database == source) {
            plan.kept_users.push(name.to_string());
            continue;
        }

        let Some(password) = passwords
            .iter()
            .find(|entry| entry.name == name)
            .map(|entry| entry.password.as_str())
            .filter(|password| !password.is_empty())
        else {
            missing.push(name.to_string());
            continue;
        };

        let mut create = doc! {
            "createUser": name,
            "pwd": password,
            "roles": retarget_all(user.get_array("roles").ok(), source, target),
        };
        copy_if_present(user, &mut create, "customData");
        copy_if_present(user, &mut create, "authenticationRestrictions");
        copy_if_present(user, &mut create, "mechanisms");

        plan.create_users.push(create);
        plan.user_names.push(name.to_string());
    }

    if !missing.is_empty() {
        return Err(format!(
            "A new password is needed for every user of {source}. Missing for: {}",
            missing.join(", ")
        ));
    }

    Ok(plan)
}

// Names (users or roles) that the two lists have in common.
fn clashes(wanted: &[String], reply: &Document, list: &str, field: &str) -> Vec<String> {
    let existing: Vec<&str> = reply
        .get_array(list)
        .into_iter()
        .flatten()
        .filter_map(Bson::as_document)
        .filter_map(|entry| entry.get_str(field).ok())
        .collect();

    wanted.iter().filter(|name| existing.contains(&name.as_str())).cloned().collect()
}

// Reads what the old database has and checks that it can be recreated under the new name.
// Changes nothing.
pub async fn prepare(
    source: &Database,
    target: &Database,
    passwords: &[UserPassword],
) -> Result<Plan, String> {
    let (source_name, target_name) = (source.name(), target.name());
    let unreadable = |what: &str, error: mongodb::error::Error| {
        server_errors::describe(&format!("read the {what} of {source_name}, which is needed to move them"), &error)
    };

    let users = source
        .run_command(doc! { "usersInfo": 1 })
        .await
        .map_err(|error| unreadable("users", error))?;

    let roles = source
        .run_command(doc! { "rolesInfo": 1, "showPrivileges": true })
        .await
        .map_err(|error| unreadable("roles", error))?;

    let current = match source.run_command(doc! { "connectionStatus": 1 }).await {
        Ok(status) => authenticated_users(&status),
        Err(_) => Vec::new(),
    };

    let plan = plan(&users, &roles, &current, passwords, source_name, target_name)?;

    // Users and roles outlive their database, so a name used before can still have some.
    let existing_users = target.run_command(doc! { "usersInfo": 1 }).await.unwrap_or_default();
    let existing_roles = target.run_command(doc! { "rolesInfo": 1 }).await.unwrap_or_default();

    let mut taken = clashes(&plan.user_names, &existing_users, "users", "user");
    taken.extend(clashes(&plan.role_names, &existing_roles, "roles", "role"));

    if !taken.is_empty() {
        return Err(format!(
            "Users or roles with these names are already defined for a database called {target_name}, left over from an earlier one: {}. Remove them or choose another name.",
            taken.join(", ")
        ));
    }

    Ok(plan)
}

// Creates the roles and users on the new database. If anything fails, what was created is removed
// again and the error is returned.
pub async fn create(target: &Database, plan: &Plan) -> Result<(), String> {
    let mut created_roles = Vec::new();
    let mut created_users = Vec::new();

    let result: Result<(), String> = async {
        for command in &plan.create_roles {
            let name = command.get_str("createRole").unwrap_or_default();
            target
                .run_command(command.clone())
                .await
                .map_err(|error| server_errors::describe(&format!("recreate the role {name}"), &error))?;
            created_roles.push(name.to_string());
        }

        for command in &plan.grant_roles {
            let name = command.get_str("updateRole").unwrap_or_default();
            target
                .run_command(command.clone())
                .await
                .map_err(|error| server_errors::describe(&format!("recreate the role {name}"), &error))?;
        }

        for command in &plan.create_users {
            let name = command.get_str("createUser").unwrap_or_default();
            target
                .run_command(command.clone())
                .await
                .map_err(|error| server_errors::describe(&format!("recreate the user {name}"), &error))?;
            created_users.push(name.to_string());
        }

        Ok(())
    }
    .await;

    if result.is_err() {
        for name in &created_users {
            let _ = target.run_command(doc! { "dropUser": name }).await;
        }

        for name in &created_roles {
            let _ = target.run_command(doc! { "dropRole": name }).await;
        }
    }

    result
}

// Removes from the old name what was moved. Returns what could not be removed, for the user to see:
// by now the rename itself has succeeded.
pub async fn remove_old(source: &Database, plan: &Plan) -> Vec<String> {
    let mut leftovers = Vec::new();

    for name in &plan.user_names {
        if let Err(error) = source.run_command(doc! { "dropUser": name }).await {
            leftovers.push(format!("The user {name} is still defined on {}: {error}", source.name()));
        }
    }

    for name in &plan.role_names {
        if let Err(error) = source.run_command(doc! { "dropRole": name }).await {
            leftovers.push(format!("The role {name} is still defined on {}: {error}", source.name()));
        }
    }

    leftovers
}

#[cfg(test)]
mod tests {
    use super::*;

    fn password(name: &str, password: &str) -> UserPassword {
        UserPassword { name: name.to_string(), password: password.to_string() }
    }

    fn users() -> Document {
        doc! {
            "users": [
                {
                    "_id": "shop.app",
                    "user": "app",
                    "db": "shop",
                    "roles": [
                        { "role": "readWrite", "db": "shop" },
                        { "role": "auditor", "db": "shop" },
                        { "role": "read", "db": "crm" },
                    ],
                    "customData": { "team": "web" },
                    "mechanisms": ["SCRAM-SHA-256"],
                    "authenticationRestrictions": [],
                },
                { "_id": "shop.admin", "user": "admin", "db": "shop", "roles": [{ "role": "dbOwner", "db": "shop" }] },
            ],
        }
    }

    fn roles() -> Document {
        doc! {
            "roles": [
                {
                    "role": "auditor",
                    "db": "shop",
                    "isBuiltin": false,
                    "roles": [{ "role": "read", "db": "shop" }, { "role": "viewer", "db": "shop" }],
                    "privileges": [
                        { "resource": { "db": "shop", "collection": "audit" }, "actions": ["find"] },
                        { "resource": { "db": "crm", "collection": "" }, "actions": ["find"] },
                        { "resource": { "cluster": true }, "actions": ["listDatabases"] },
                    ],
                },
                { "role": "viewer", "db": "shop", "isBuiltin": false, "roles": [], "privileges": [] },
                { "role": "read", "db": "shop", "isBuiltin": true, "roles": [], "privileges": [] },
                { "role": "elsewhere", "db": "crm", "isBuiltin": false, "roles": [], "privileges": [] },
            ],
        }
    }

    #[test]
    fn users_are_recreated_with_their_roles_pointing_at_the_new_name() {
        let plan = plan(&users(), &roles(), &[], &[password("app", "new-1"), password("admin", "new-2")], "shop", "store")
            .unwrap();

        assert_eq!(plan.user_names, ["app", "admin"]);
        assert!(plan.kept_users.is_empty());
        assert_eq!(
            plan.create_users,
            vec![
                doc! {
                    "createUser": "app",
                    "pwd": "new-1",
                    "roles": [
                        { "role": "readWrite", "db": "store" },
                        { "role": "auditor", "db": "store" },
                        { "role": "read", "db": "crm" },
                    ],
                    "customData": { "team": "web" },
                    "mechanisms": ["SCRAM-SHA-256"],
                },
                doc! { "createUser": "admin", "pwd": "new-2", "roles": [{ "role": "dbOwner", "db": "store" }] },
            ]
        );
    }

    #[test]
    fn custom_roles_are_recreated_in_two_passes() {
        let plan = plan(&doc! {}, &roles(), &[], &[], "shop", "store").unwrap();

        assert_eq!(plan.role_names, ["auditor", "viewer"]);
        assert_eq!(
            plan.create_roles,
            vec![
                doc! {
                    "createRole": "auditor",
                    "privileges": [
                        { "resource": { "db": "store", "collection": "audit" }, "actions": ["find"] },
                        { "resource": { "db": "crm", "collection": "" }, "actions": ["find"] },
                        { "resource": { "cluster": true }, "actions": ["listDatabases"] },
                    ],
                    "roles": [],
                },
                doc! { "createRole": "viewer", "privileges": [], "roles": [] },
            ]
        );
        assert_eq!(
            plan.grant_roles,
            vec![doc! {
                "updateRole": "auditor",
                "roles": [{ "role": "read", "db": "store" }, { "role": "viewer", "db": "store" }],
            }]
        );
    }

    #[test]
    fn the_connections_own_user_stays_where_it_is() {
        let current = [("admin".to_string(), "shop".to_string())];
        let plan = plan(&users(), &doc! {}, &current, &[password("app", "new-1")], "shop", "store").unwrap();

        assert_eq!(plan.user_names, ["app"]);
        assert_eq!(plan.kept_users, ["admin"]);
    }

    #[test]
    fn a_user_of_the_same_name_on_another_database_is_not_the_current_one() {
        let current = [("admin".to_string(), "admin".to_string())];
        let plan =
            plan(&users(), &doc! {}, &current, &[password("app", "a"), password("admin", "b")], "shop", "store").unwrap();

        assert_eq!(plan.user_names, ["app", "admin"]);
    }

    #[test]
    fn every_moved_user_needs_a_password() {
        let error = plan(&users(), &doc! {}, &[], &[password("app", ""), password("ghost", "x")], "shop", "store")
            .unwrap_err();

        assert!(error.contains("app, admin"), "{error}");
    }

    #[test]
    fn a_database_without_users_or_roles_needs_nothing() {
        assert_eq!(plan(&doc! {}, &doc! {}, &[], &[], "shop", "store").unwrap(), Plan::default());
    }

    #[test]
    fn names_already_taken_under_the_new_name_are_found() {
        let wanted = vec!["app".to_string(), "admin".to_string()];
        let reply = doc! { "users": [{ "user": "admin", "db": "store" }, { "user": "other", "db": "store" }] };

        assert_eq!(clashes(&wanted, &reply, "users", "user"), ["admin"]);
        assert!(clashes(&wanted, &doc! {}, "users", "user").is_empty());
    }
}
