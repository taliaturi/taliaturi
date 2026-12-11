use serde::{Deserialize, Serialize};

use crate::{environments::Environment, ssh::SshSettings};

const SERVICE: &str = "Taliaturi";

// Where connection strings live. They carry credentials, so they never go into the app's own files.
pub trait SecretStore {
    fn set(&self, connection_id: &str, secret: &str) -> Result<(), String>;
    fn get(&self, connection_id: &str) -> Result<Option<String>, String>;
    fn delete(&self, connection_id: &str) -> Result<(), String>;
}

// The operating system's credential store: Windows Credential Manager, macOS Keychain, Secret Service.
pub struct Keyring;

impl Keyring {
    fn entry(connection_id: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, &format!("connection:{connection_id}"))
            .map_err(|error| format!("Failed to open the system credential store: {error}"))
    }
}

impl SecretStore for Keyring {
    fn set(&self, connection_id: &str, secret: &str) -> Result<(), String> {
        Self::entry(connection_id)?
            .set_password(secret)
            .map_err(|error| format!("Failed to save the connection string in the system credential store: {error}"))
    }

    fn get(&self, connection_id: &str) -> Result<Option<String>, String> {
        match Self::entry(connection_id)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(format!(
                "Failed to read the connection string from the system credential store: {error}"
            )),
        }
    }

    fn delete(&self, connection_id: &str) -> Result<(), String> {
        match Self::entry(connection_id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(format!(
                "Failed to remove the connection string from the system credential store: {error}"
            )),
        }
    }
}

// A connection as written to connections.json.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionRecord {
    pub id: String,
    pub name: String,
    // Only present in files written before connection strings moved to the credential store.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_string: Option<String>,
    // Absent in files written before environments existed.
    #[serde(default)]
    pub environment: Environment,
    // The SSH server the connection goes through, when it does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh: Option<SshSettings>,
}

// Where the password or key passphrase of a connection's SSH server is kept in the credential store.
pub fn ssh_secret_id(connection_id: &str) -> String {
    format!("ssh:{connection_id}")
}

// Moves connection strings still stored in the file into the secret store.
// A string is dropped from its record only once it can be read back from the store,
// so a failure leaves the connection usable. Returns whether any record changed, and the failures.
pub fn migrate(records: &mut [ConnectionRecord], store: &dyn SecretStore) -> (bool, Vec<String>) {
    let mut changed = false;
    let mut errors = Vec::new();

    for record in records.iter_mut() {
        let Some(secret) = record.connection_string.as_deref() else {
            continue;
        };

        let moved = store.set(&record.id, secret).and_then(|()| match store.get(&record.id)? {
            Some(saved) if saved == secret => Ok(()),
            _ => Err("The credential store did not return the saved connection string".to_string()),
        });

        match moved {
            Ok(()) => {
                record.connection_string = None;
                changed = true;
            }
            Err(error) => errors.push(format!("{}: {error}", record.name)),
        }
    }

    (changed, errors)
}

// The connection string of a record: from the store, or from the file if it hasn't been migrated yet.
pub fn resolve(record: &ConnectionRecord, store: &dyn SecretStore) -> Result<String, String> {
    if let Some(secret) = store.get(&record.id)? {
        return Ok(secret);
    }

    record.connection_string.clone().ok_or_else(|| {
        format!(
            "The connection string of \"{}\" is missing from the system credential store. Edit the connection and enter it again.",
            record.name
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, collections::HashMap};

    #[derive(Default)]
    struct MemoryStore {
        secrets: RefCell<HashMap<String, String>>,
        // Ids whose writes fail, or are silently lost.
        failing: Vec<&'static str>,
        forgetting: Vec<&'static str>,
    }

    impl SecretStore for MemoryStore {
        fn set(&self, connection_id: &str, secret: &str) -> Result<(), String> {
            if self.failing.contains(&connection_id) {
                return Err("store unavailable".to_string());
            }

            if !self.forgetting.contains(&connection_id) {
                self.secrets.borrow_mut().insert(connection_id.to_string(), secret.to_string());
            }

            Ok(())
        }

        fn get(&self, connection_id: &str) -> Result<Option<String>, String> {
            Ok(self.secrets.borrow().get(connection_id).cloned())
        }

        fn delete(&self, connection_id: &str) -> Result<(), String> {
            self.secrets.borrow_mut().remove(connection_id);
            Ok(())
        }
    }

    fn record(id: &str, secret: Option<&str>) -> ConnectionRecord {
        ConnectionRecord {
            environment: Environment::None,
            id: id.to_string(),
            name: format!("Connection {id}"),
            connection_string: secret.map(str::to_string),
            ssh: None,
        }
    }

    #[test]
    fn migration_moves_strings_out_of_the_records() {
        let store = MemoryStore::default();
        let mut records = vec![record("a", Some("mongodb://user:pw@host")), record("b", None)];

        let (changed, errors) = migrate(&mut records, &store);

        assert!(changed);
        assert!(errors.is_empty());
        assert_eq!(records, vec![record("a", None), record("b", None)]);
        assert_eq!(store.get("a").unwrap().as_deref(), Some("mongodb://user:pw@host"));
    }

    #[test]
    fn migration_keeps_the_string_when_the_store_fails() {
        let store = MemoryStore { failing: vec!["a"], ..MemoryStore::default() };
        let mut records = vec![record("a", Some("secret-a")), record("b", Some("secret-b"))];

        let (changed, errors) = migrate(&mut records, &store);

        assert!(changed);
        assert_eq!(errors.len(), 1);
        assert_eq!(records, vec![record("a", Some("secret-a")), record("b", None)]);
    }

    #[test]
    fn migration_keeps_the_string_when_it_cannot_be_read_back() {
        let store = MemoryStore { forgetting: vec!["a"], ..MemoryStore::default() };
        let mut records = vec![record("a", Some("secret-a"))];

        let (changed, errors) = migrate(&mut records, &store);

        assert!(!changed);
        assert_eq!(errors.len(), 1);
        assert_eq!(records, vec![record("a", Some("secret-a"))]);
    }

    #[test]
    fn nothing_changes_when_there_is_nothing_to_migrate() {
        let store = MemoryStore::default();
        let mut records = vec![record("a", None)];

        assert_eq!(migrate(&mut records, &store), (false, Vec::new()));
    }

    #[test]
    fn the_store_wins_over_a_leftover_string_in_the_file() {
        let store = MemoryStore::default();
        store.set("a", "from-store").unwrap();

        assert_eq!(resolve(&record("a", Some("from-file")), &store).unwrap(), "from-store");
        assert_eq!(resolve(&record("b", Some("from-file")), &store).unwrap(), "from-file");
        assert!(resolve(&record("c", None), &store).unwrap_err().contains("missing"));
    }

    #[test]
    fn migrated_records_are_written_without_the_string() {
        let json = serde_json::to_string(&record("a", None)).unwrap();
        assert_eq!(json, r#"{"id":"a","name":"Connection a","environment":"none"}"#);

        let legacy: ConnectionRecord =
            serde_json::from_str(r#"{"id":"a","name":"Connection a","connectionString":"secret"}"#).unwrap();
        assert_eq!(legacy, record("a", Some("secret")));
    }

    // Touches the real credential store of this machine, so it only runs on request.
    #[test]
    #[ignore]
    fn system_credential_store_round_trip() {
        let id = "taliaturi-self-test";
        let secret = "mongodb://user:p%40ss@example.invalid:27017/?authSource=admin";

        Keyring.set(id, secret).unwrap();
        assert_eq!(Keyring.get(id).unwrap().as_deref(), Some(secret));

        Keyring.delete(id).unwrap();
        assert_eq!(Keyring.get(id).unwrap(), None);
        Keyring.delete(id).unwrap();
    }
}
