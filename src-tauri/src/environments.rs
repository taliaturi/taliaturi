use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::AppState;

// What a connection is for. A production connection opens with its writes locked: nothing is
// written through it until the user unlocks writes, and they lock again when it disconnects.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Environment {
    #[default]
    None,
    Development,
    Test,
    Production,
}

// Connections open now that are production ones, and those of them whose writes are unlocked.
#[derive(Debug, Default)]
pub struct WriteLocks {
    production: HashSet<String>,
    unlocked: HashSet<String>,
}

impl WriteLocks {
    // A connection opening, or a connected one whose environment was edited: it starts locked.
    pub fn set_environment(&mut self, connection_id: &str, environment: Environment) {
        self.unlocked.remove(connection_id);

        if environment == Environment::Production {
            self.production.insert(connection_id.to_string());
        } else {
            self.production.remove(connection_id);
        }
    }

    pub fn forget(&mut self, connection_id: &str) {
        self.production.remove(connection_id);
        self.unlocked.remove(connection_id);
    }

    pub fn set_unlocked(&mut self, connection_id: &str, unlocked: bool) {
        if unlocked && self.production.contains(connection_id) {
            self.unlocked.insert(connection_id.to_string());
        } else {
            self.unlocked.remove(connection_id);
        }
    }

    pub fn is_locked(&self, connection_id: &str) -> bool {
        self.production.contains(connection_id) && !self.unlocked.contains(connection_id)
    }
}

pub fn with_locks<T>(state: &State<AppState>, action: impl FnOnce(&mut WriteLocks) -> T) -> Result<T, String> {
    let mut locks = state
        .write_locks
        .lock()
        .map_err(|_| "Failed to acquire write lock state".to_string())?;

    Ok(action(&mut locks))
}

// Every command that writes to a server calls this first.
pub fn ensure_writable(state: &State<AppState>, connection_id: &str) -> Result<(), String> {
    if with_locks(state, |locks| locks.is_locked(connection_id))? {
        return Err("This is a production connection and its writes are locked. Unlock writes to change anything.".to_string());
    }

    Ok(())
}

#[tauri::command]
pub fn set_writes_unlocked(state: State<'_, AppState>, connection_id: String, unlocked: bool) -> Result<(), String> {
    with_locks(&state, |locks| locks.set_unlocked(&connection_id, unlocked))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_production_connection_is_locked_until_unlocked() {
        let mut locks = WriteLocks::default();
        locks.set_environment("prod", Environment::Production);
        locks.set_environment("dev", Environment::Development);

        assert!(locks.is_locked("prod"));
        assert!(!locks.is_locked("dev"));
        assert!(!locks.is_locked("unknown"));

        locks.set_unlocked("prod", true);
        assert!(!locks.is_locked("prod"));

        locks.set_unlocked("prod", false);
        assert!(locks.is_locked("prod"));
    }

    #[test]
    fn writes_lock_again_when_the_connection_reopens_or_its_environment_changes() {
        let mut locks = WriteLocks::default();
        locks.set_environment("prod", Environment::Production);
        locks.set_unlocked("prod", true);

        locks.set_environment("prod", Environment::Production);
        assert!(locks.is_locked("prod"));

        locks.set_environment("prod", Environment::Test);
        assert!(!locks.is_locked("prod"));

        locks.set_environment("prod", Environment::Production);
        locks.set_unlocked("prod", true);
        locks.forget("prod");
        locks.set_environment("prod", Environment::Production);
        assert!(locks.is_locked("prod"));
    }

    #[test]
    fn only_production_connections_can_be_unlocked() {
        let mut locks = WriteLocks::default();
        locks.set_unlocked("dev", true);
        locks.set_environment("dev", Environment::Production);

        assert!(locks.is_locked("dev"));
    }

    #[test]
    fn records_without_an_environment_read_as_none() {
        assert_eq!(serde_json::from_str::<Environment>("\"production\"").unwrap(), Environment::Production);
        assert_eq!(Environment::default(), Environment::None);
    }
}
