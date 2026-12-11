use mongodb::bson::{doc, Bson, Document};
use serde::Serialize;
use tauri::State;

use crate::{client_for, documents::parse_document, server_errors, AppState};

// A collection's validation rules: reading them, checking the documents against new ones before
// they apply, and applying them with collMod.

const SHOWN_FAILURES: i64 = 5;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Validation {
    // Canonical Extended JSON; null when the collection has none.
    validator: Option<serde_json::Value>,
    // "strict", "moderate" or "off"
    level: String,
    // "error" or "warn"
    action: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationCheck {
    // Documents that would fail the rules, out of all of them.
    failing: u64,
    total: u64,
    // The _id of a few of them.
    examples: Vec<serde_json::Value>,
}

pub fn validation_from(options: &Document) -> Validation {
    Validation {
        validator: options
            .get_document("validator")
            .ok()
            .filter(|validator| !validator.is_empty())
            .map(|validator| Bson::Document(validator.clone()).into_canonical_extjson()),
        level: options.get_str("validationLevel").unwrap_or("strict").to_string(),
        action: options.get_str("validationAction").unwrap_or("error").to_string(),
    }
}

#[tauri::command]
pub async fn get_validation(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
) -> Result<Validation, String> {
    // The options as the server stores them, rather than as the driver's types.
    let reply = client_for(&state, &connection_id)?
        .database(&database_name)
        .run_command(doc! { "listCollections": 1, "filter": { "name": &collection_name } })
        .await
        .map_err(|error| server_errors::describe("read the collection's options", &error))?;
    let options = reply
        .get_document("cursor")
        .ok()
        .and_then(|cursor| cursor.get_array("firstBatch").ok())
        .and_then(|batch| batch.first())
        .and_then(Bson::as_document)
        .ok_or_else(|| format!("{database_name}.{collection_name} was not found"))?
        .get_document("options")
        .cloned()
        .unwrap_or_default();
    Ok(validation_from(&options))
}

fn validator_of(text: &str) -> Result<Document, String> {
    parse_document("validator", Some(text))?.ok_or_else(|| "Write the rules, or remove them all".to_string())
}

// How many documents the rules would refuse today, without applying them.
#[tauri::command]
pub async fn check_validation(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    validator: String,
) -> Result<ValidationCheck, String> {
    let validator = validator_of(&validator)?;
    let collection = client_for(&state, &connection_id)?.database(&database_name).collection::<Document>(&collection_name);
    let failing_filter = doc! { "$nor": [validator] };

    let failing = collection
        .count_documents(failing_filter.clone())
        .await
        .map_err(|error| server_errors::describe("check the documents", &error))?;
    let total = collection.estimated_document_count().await.map_err(|error| server_errors::describe("count the documents", &error))?;

    let mut examples = Vec::new();
    if failing > 0 {
        let mut cursor = collection
            .find(failing_filter)
            .projection(doc! { "_id": 1 })
            .limit(SHOWN_FAILURES)
            .await
            .map_err(|error| server_errors::describe("check the documents", &error))?;
        while cursor.advance().await.map_err(|error| server_errors::describe("check the documents", &error))? {
            let document: Document = cursor.deserialize_current().map_err(|error| error.to_string())?;
            if let Some(id) = document.get("_id") {
                examples.push(id.clone().into_canonical_extjson());
            }
        }
    }

    Ok(ValidationCheck { failing, total: total.max(failing), examples })
}

// Applies the rules; an empty validator removes them.
#[tauri::command]
pub async fn set_validation(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    validator: String,
    level: String,
    action: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;
    let validator = if validator.trim().is_empty() { Document::new() } else { validator_of(&validator)? };
    if !["strict", "moderate", "off"].contains(&level.as_str()) {
        return Err(format!("{level} is not a validation level"));
    }
    if !["error", "warn"].contains(&action.as_str()) {
        return Err(format!("{action} is not a validation action"));
    }

    client_for(&state, &connection_id)?
        .database(&database_name)
        .run_command(doc! {
            "collMod": &collection_name,
            "validator": validator,
            "validationLevel": level,
            "validationAction": action,
        })
        .await
        .map_err(|error| server_errors::describe("change the validation rules", &error))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validation_is_read_from_the_options() {
        let read = validation_from(&doc! { "validator": { "a": { "$type": "int" } }, "validationLevel": "moderate" });
        assert_eq!(read.validator, Some(serde_json::json!({ "a": { "$type": "int" } })));
        assert_eq!((read.level.as_str(), read.action.as_str()), ("moderate", "error"));

        let none = validation_from(&doc! { "validator": {} });
        assert_eq!(none, Validation { validator: None, level: "strict".into(), action: "error".into() });
    }
}
