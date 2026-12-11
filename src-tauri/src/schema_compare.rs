use std::collections::BTreeMap;

use mongodb::{
    bson::{doc, Bson, Document},
    Database,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{client_for, clone::first_batch, clone::index_spec_for_clone, indexes::as_number, server_errors, AppState};

// Options the server lets collMod change on an existing collection or view.
const CHANGEABLE: [&str; 7] = [
    "validator",
    "validationLevel",
    "validationAction",
    "expireAfterSeconds",
    "changeStreamPreAndPostImages",
    "viewOn",
    "pipeline",
];

// Index options the server decides by itself, which differ between versions without meaning anything.
const SERVER_INDEX_OPTIONS: [&str; 3] = ["textIndexVersion", "2dsphereIndexVersion", "language_override"];

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Presence {
    Both,
    SourceOnly,
    TargetOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum IndexStatus {
    Same,
    // The same index under another name in the target.
    Renamed,
    Missing,
    Extra,
    Different,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionDiff {
    key: String,
    // Canonical Extended JSON; null where the side doesn't set it.
    source: serde_json::Value,
    target: serde_json::Value,
    changeable: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexDiff {
    name: String,
    status: IndexStatus,
    // The index as createIndexes takes it, in canonical Extended JSON.
    source: Option<serde_json::Value>,
    target: Option<serde_json::Value>,
    // For a renamed index: its name in the target.
    target_name: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionDiff {
    name: String,
    presence: Presence,
    // "collection" or "view", on each side where it exists.
    source_type: Option<String>,
    target_type: Option<String>,
    options: Vec<OptionDiff>,
    indexes: Vec<IndexDiff>,
}

// What a database holds, as far as its shape goes.
#[derive(Debug, Default)]
pub struct Schema {
    // listCollections entries by name.
    collections: BTreeMap<String, Document>,
    // listIndexes entries, prepared for createIndexes, by collection.
    indexes: BTreeMap<String, Vec<Document>>,
}

// Numbers compare by value, documents by their fields whatever their order, arrays in order.
fn same_value(a: &Bson, b: &Bson) -> bool {
    match (a, b) {
        (Bson::Document(a), Bson::Document(b)) => same_document(a, b),
        (Bson::Array(a), Bson::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_value(a, b)),
        _ => match (as_number(a), as_number(b)) {
            (Some(a), Some(b)) => a == b,
            _ => a == b,
        },
    }
}

fn same_document(a: &Document, b: &Document) -> bool {
    a.len() == b.len() && a.iter().all(|(key, value)| b.get(key).is_some_and(|other| same_value(value, other)))
}

// Two index specifications build the same index: the same keys in the same order, and the same options.
fn same_index(a: &Document, b: &Document) -> bool {
    let keys = |spec: &Document| spec.get_document("key").map(|key| key.iter().map(|(field, value)| (field.clone(), value.clone())).collect::<Vec<_>>()).unwrap_or_default();
    let options = |spec: &Document| {
        let mut options = spec.clone();
        for ignored in ["key", "name"].iter().chain(SERVER_INDEX_OPTIONS.iter()) {
            options.remove(*ignored);
        }
        options
    };

    let (a_keys, b_keys) = (keys(a), keys(b));
    a_keys.len() == b_keys.len()
        && a_keys.iter().zip(&b_keys).all(|((a_field, a_value), (b_field, b_value))| a_field == b_field && same_value(a_value, b_value))
        && same_document(&options(a), &options(b))
}

fn json(document: &Document) -> serde_json::Value {
    Bson::Document(document.clone()).into_canonical_extjson()
}

fn options_of(spec: &Document) -> Document {
    spec.get_document("options").cloned().unwrap_or_default()
}

fn type_of(spec: &Document) -> String {
    spec.get_str("type").unwrap_or("collection").to_string()
}

fn implicit_default(key: &str) -> Option<Bson> {
    match key {
        "validationLevel" => Some(Bson::String("strict".into())),
        "validationAction" => Some(Bson::String("error".into())),
        _ => None,
    }
}

fn compare_options(source: &Document, target: &Document) -> Vec<OptionDiff> {
    let mut keys: Vec<&String> = source.keys().chain(target.keys().filter(|key| !source.contains_key(key.as_str()))).collect();
    keys.dedup();

    // An option left out means its default, which the server may also write out after a change.
    let value = |options: &Document, key: &str| options.get(key).cloned().or_else(|| implicit_default(key));

    keys.into_iter()
        .filter(|key| match (value(source, key), value(target, key)) {
            (Some(a), Some(b)) => !same_value(&a, &b),
            _ => true,
        })
        .map(|key| OptionDiff {
            key: key.clone(),
            source: source.get(key.as_str()).cloned().map(Bson::into_canonical_extjson).unwrap_or(serde_json::Value::Null),
            target: target.get(key.as_str()).cloned().map(Bson::into_canonical_extjson).unwrap_or(serde_json::Value::Null),
            changeable: CHANGEABLE.contains(&key.as_str()),
        })
        .collect()
}

fn compare_indexes(source: &[Document], target: &[Document]) -> Vec<IndexDiff> {
    let name = |spec: &Document| spec.get_str("name").unwrap_or_default().to_string();
    let mut diffs = Vec::new();

    for spec in source {
        let index = name(spec);
        let diff = match target.iter().find(|other| name(other) == index) {
            Some(other) if same_index(spec, other) => IndexDiff { name: index, status: IndexStatus::Same, source: Some(json(spec)), target: Some(json(other)), target_name: None },
            Some(other) => IndexDiff { name: index, status: IndexStatus::Different, source: Some(json(spec)), target: Some(json(other)), target_name: None },
            None => match target.iter().find(|other| same_index(spec, other) && !source.iter().any(|mine| name(mine) == name(other))) {
                Some(other) => IndexDiff { name: index, status: IndexStatus::Renamed, source: Some(json(spec)), target: Some(json(other)), target_name: Some(name(other)) },
                None => IndexDiff { name: index, status: IndexStatus::Missing, source: Some(json(spec)), target: None, target_name: None },
            },
        };
        diffs.push(diff);
    }

    let renamed: Vec<String> = diffs.iter().filter_map(|diff| diff.target_name.clone()).collect();
    for spec in target {
        let index = name(spec);
        if !source.iter().any(|mine| name(mine) == index) && !renamed.contains(&index) {
            diffs.push(IndexDiff { name: index, status: IndexStatus::Extra, source: None, target: Some(json(spec)), target_name: None });
        }
    }

    diffs
}

pub fn compare(source: &Schema, target: &Schema) -> Vec<CollectionDiff> {
    let mut names: Vec<&String> = source.collections.keys().chain(target.collections.keys()).collect();
    names.sort();
    names.dedup();

    names
        .into_iter()
        .map(|name| {
            let (from, to) = (source.collections.get(name), target.collections.get(name));
            let no_indexes = Vec::new();

            CollectionDiff {
                name: name.clone(),
                presence: match (from, to) {
                    (Some(_), Some(_)) => Presence::Both,
                    (Some(_), None) => Presence::SourceOnly,
                    _ => Presence::TargetOnly,
                },
                source_type: from.map(type_of),
                target_type: to.map(type_of),
                options: match (from, to) {
                    (Some(from), Some(to)) => compare_options(&options_of(from), &options_of(to)),
                    _ => Vec::new(),
                },
                indexes: compare_indexes(
                    source.indexes.get(name).unwrap_or(&no_indexes),
                    target.indexes.get(name).unwrap_or(&no_indexes),
                ),
            }
        })
        .collect()
}

async fn read_schema(database: &Database) -> Result<Schema, String> {
    let reply = database
        .run_command(doc! { "listCollections": 1 })
        .await
        .map_err(|error| server_errors::describe("list the collections", &error))?;
    let mut schema = Schema::default();

    for spec in first_batch(&reply)?.iter().filter_map(Bson::as_document) {
        let Ok(name) = spec.get_str("name") else { continue };
        if name.starts_with("system.") {
            continue;
        }

        if type_of(spec) == "collection" {
            schema.indexes.insert(name.to_string(), read_indexes(database, name).await?);
        }
        schema.collections.insert(name.to_string(), spec.clone());
    }

    Ok(schema)
}

async fn read_indexes(database: &Database, collection: &str) -> Result<Vec<Document>, String> {
    let reply = database
        .run_command(doc! { "listIndexes": collection })
        .await
        .map_err(|error| server_errors::describe(&format!("list the indexes of {collection}"), &error))?;

    Ok(first_batch(&reply)?.iter().filter_map(Bson::as_document).filter_map(index_spec_for_clone).collect())
}

#[tauri::command]
pub async fn compare_schemas(
    state: State<'_, AppState>,
    source_connection_id: String,
    source_database: String,
    target_connection_id: String,
    target_database: String,
) -> Result<Vec<CollectionDiff>, String> {
    let source = client_for(&state, &source_connection_id)?.database(&source_database);
    let target = client_for(&state, &target_connection_id)?.database(&target_database);

    Ok(compare(&read_schema(&source).await?, &read_schema(&target).await?))
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SchemaChange {
    // Creates the collection or view as the source has it, with its indexes.
    #[serde(rename_all = "camelCase")]
    CreateCollection { collection: String },
    #[serde(rename_all = "camelCase")]
    CreateIndex { collection: String, index: String },
    // Drops the target's index of that name and creates the source's.
    #[serde(rename_all = "camelCase")]
    ReplaceIndex { collection: String, index: String },
    #[serde(rename_all = "camelCase")]
    DropIndex { collection: String, index: String },
    // Gives the target the source's values of these options.
    #[serde(rename_all = "camelCase")]
    UpdateOptions { collection: String, keys: Vec<String> },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeResult {
    ok: bool,
    // What was done, or why it failed.
    message: String,
}

// The value an option takes when the source doesn't set it, so that collMod removes it from the target.
fn unset_value(key: &str) -> Option<Bson> {
    match key {
        "validator" => Some(Bson::Document(Document::new())),
        "validationLevel" => Some(Bson::String("strict".into())),
        "validationAction" => Some(Bson::String("error".into())),
        "expireAfterSeconds" => Some(Bson::String("off".into())),
        "changeStreamPreAndPostImages" => Some(Bson::Document(doc! { "enabled": false })),
        _ => None,
    }
}

pub fn coll_mod(collection: &str, source_options: &Document, keys: &[String]) -> Result<Document, String> {
    let mut command = doc! { "collMod": collection };

    for key in keys {
        if !CHANGEABLE.contains(&key.as_str()) {
            return Err(format!("{key} can't be changed once {collection} exists"));
        }

        match source_options.get(key).cloned().or_else(|| unset_value(key)) {
            Some(value) => command.insert(key, value),
            None => return Err(format!("{key} can't be removed from {collection}")),
        };
    }

    Ok(command)
}

// Collections first, then views, which may read from them; then the indexes and options.
fn order(changes: &mut [SchemaChange], source: &Schema) {
    let rank = |change: &SchemaChange| match change {
        SchemaChange::CreateCollection { collection } => usize::from(source.collections.get(collection).map(type_of).as_deref() == Some("view")),
        SchemaChange::DropIndex { .. } => 2,
        _ => 3,
    };
    changes.sort_by_key(rank);
}

async fn create_index(target: &Database, collection: &str, spec: &Document) -> Result<(), String> {
    target
        .run_command(doc! { "createIndexes": collection, "indexes": [spec.clone()] })
        .await
        .map(|_| ())
        .map_err(|error| server_errors::describe("create the index", &error))
}

async fn apply(target: &Database, source: &Schema, change: &SchemaChange) -> Result<String, String> {
    let source_index = |collection: &str, index: &str| {
        source
            .indexes
            .get(collection)
            .and_then(|indexes| indexes.iter().find(|spec| spec.get_str("name").ok() == Some(index)))
            .cloned()
            .ok_or_else(|| format!("{collection} has no index {index} in the source any more"))
    };
    let drop_index = |collection: &str, index: &str| {
        let command = doc! { "dropIndexes": collection, "index": index };
        async move { target.run_command(command).await.map(|_| ()).map_err(|error| server_errors::describe("drop the index", &error)) }
    };

    match change {
        SchemaChange::CreateCollection { collection } => {
            let spec = source.collections.get(collection).ok_or_else(|| format!("{collection} is no longer in the source"))?;
            let mut create = doc! { "create": collection };
            create.extend(options_of(spec));
            target.run_command(create).await.map_err(|error| server_errors::describe(&format!("create {collection}"), &error))?;

            let indexes = source.indexes.get(collection).cloned().unwrap_or_default();
            for spec in &indexes {
                create_index(target, collection, spec).await?;
            }

            Ok(match indexes.len() {
                0 => format!("Created {collection}"),
                1 => format!("Created {collection} with its index"),
                count => format!("Created {collection} with its {count} indexes"),
            })
        }
        SchemaChange::CreateIndex { collection, index } => {
            create_index(target, collection, &source_index(collection, index)?).await?;
            Ok(format!("Created the index {index} on {collection}"))
        }
        SchemaChange::ReplaceIndex { collection, index } => {
            let spec = source_index(collection, index)?;
            drop_index(collection, index).await?;
            create_index(target, collection, &spec).await?;
            Ok(format!("Replaced the index {index} on {collection}"))
        }
        SchemaChange::DropIndex { collection, index } => {
            if index == "_id_" {
                return Err("The index on _id can't be dropped".to_string());
            }
            drop_index(collection, index).await?;
            Ok(format!("Dropped the index {index} from {collection}"))
        }
        SchemaChange::UpdateOptions { collection, keys } => {
            let spec = source.collections.get(collection).ok_or_else(|| format!("{collection} is no longer in the source"))?;
            let command = coll_mod(collection, &options_of(spec), keys)?;
            target.run_command(command).await.map_err(|error| server_errors::describe(&format!("change the options of {collection}"), &error))?;
            Ok(format!("Changed {} on {collection}", keys.join(", ")))
        }
    }
}

// Makes the target database like the source in what was chosen, reading the source again first.
// Each change goes ahead on its own: one that fails doesn't stop the others.
#[tauri::command]
pub async fn apply_schema_changes(
    state: State<'_, AppState>,
    source_connection_id: String,
    source_database: String,
    target_connection_id: String,
    target_database: String,
    mut changes: Vec<SchemaChange>,
) -> Result<Vec<ChangeResult>, String> {
    crate::environments::ensure_writable(&state, &target_connection_id)?;

    let source = read_schema(&client_for(&state, &source_connection_id)?.database(&source_database)).await?;
    let target = client_for(&state, &target_connection_id)?.database(&target_database);
    order(&mut changes, &source);

    let mut results = Vec::new();
    for change in &changes {
        results.push(match apply(&target, &source, change).await {
            Ok(message) => ChangeResult { ok: true, message },
            Err(message) => ChangeResult { ok: false, message },
        });
    }

    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn schema(collections: Vec<Document>, indexes: Vec<(&str, Vec<Document>)>) -> Schema {
        Schema {
            collections: collections.into_iter().map(|spec| (spec.get_str("name").unwrap().to_string(), spec)).collect(),
            indexes: indexes.into_iter().map(|(name, specs)| (name.to_string(), specs)).collect(),
        }
    }

    #[test]
    fn collections_and_options_are_compared() {
        let source = schema(
            vec![
                doc! { "name": "orders", "type": "collection", "options": { "validator": { "a": { "$type": "int" } }, "validationLevel": "strict", "capped": true, "size": 4096_i64 } },
                doc! { "name": "only_here", "type": "collection", "options": {} },
                doc! { "name": "recent", "type": "view", "options": { "viewOn": "orders", "pipeline": [] } },
            ],
            vec![],
        );
        let target = schema(
            vec![
                doc! { "name": "orders", "type": "collection", "options": { "size": 4096, "capped": true, "validationLevel": "moderate", "validationAction": "error" } },
                doc! { "name": "only_there", "type": "collection", "options": {} },
                doc! { "name": "recent", "type": "view", "options": { "pipeline": [], "viewOn": "orders" } },
            ],
            vec![],
        );
        let diffs = compare(&source, &target);
        let names: Vec<(&str, Presence)> = diffs.iter().map(|diff| (diff.name.as_str(), diff.presence)).collect();

        assert_eq!(names, [("only_here", Presence::SourceOnly), ("only_there", Presence::TargetOnly), ("orders", Presence::Both), ("recent", Presence::Both)]);

        // Numbers compare by value and fields in any order; only what really differs is listed.
        let orders = &diffs[2].options;
        assert_eq!(orders.iter().map(|option| (option.key.as_str(), option.changeable)).collect::<Vec<_>>(), [("validator", true), ("validationLevel", true)]);
        assert_eq!(orders[0].target, serde_json::Value::Null);
        assert!(diffs[3].options.is_empty());
        assert_eq!(diffs[3].source_type.as_deref(), Some("view"));
    }

    #[test]
    fn indexes_are_matched_by_name_and_by_what_they_index() {
        let source = schema(
            vec![doc! { "name": "people", "options": {} }],
            vec![(
                "people",
                vec![
                    doc! { "key": { "email": 1 }, "name": "email_1", "unique": true },
                    doc! { "key": { "a": 1, "b": -1 }, "name": "a_b" },
                    doc! { "key": { "city": 1 }, "name": "city_1" },
                    doc! { "key": { "zip": 1 }, "name": "zip_1" },
                    doc! { "key": { "_fts": "text", "_ftsx": 1 }, "name": "bio_text", "textIndexVersion": 3 },
                ],
            )],
        );
        let target = schema(
            vec![doc! { "name": "people", "options": {} }],
            vec![(
                "people",
                vec![
                    doc! { "key": { "email": 1_i64 }, "unique": true, "name": "email_1" },
                    doc! { "key": { "b": -1, "a": 1 }, "name": "a_b" },
                    doc! { "key": { "city": 1 }, "name": "by_city" },
                    doc! { "key": { "old": 1 }, "name": "old_1" },
                    doc! { "key": { "_fts": "text", "_ftsx": 1 }, "name": "bio_text", "textIndexVersion": 2 },
                ],
            )],
        );
        let statuses: Vec<(String, IndexStatus)> = compare(&source, &target)[0].indexes.iter().map(|diff| (diff.name.clone(), diff.status)).collect();

        assert_eq!(
            statuses,
            [
                ("email_1".to_string(), IndexStatus::Same),
                ("a_b".to_string(), IndexStatus::Different),
                ("city_1".to_string(), IndexStatus::Renamed),
                ("zip_1".to_string(), IndexStatus::Missing),
                ("bio_text".to_string(), IndexStatus::Same),
                ("old_1".to_string(), IndexStatus::Extra),
            ]
        );
    }

    #[test]
    fn options_are_changed_with_coll_mod_and_removed_by_their_defaults() {
        let source = doc! { "validator": { "a": 1 }, "capped": true };

        assert_eq!(
            coll_mod("orders", &source, &["validator".into(), "validationLevel".into(), "expireAfterSeconds".into()]).unwrap(),
            doc! { "collMod": "orders", "validator": { "a": 1 }, "validationLevel": "strict", "expireAfterSeconds": "off" }
        );
        assert!(coll_mod("orders", &source, &["capped".into()]).is_err());
        assert!(coll_mod("orders", &source, &["viewOn".into()]).is_err());
    }

    #[test]
    fn changes_create_collections_then_views_then_the_rest() {
        let source = schema(
            vec![doc! { "name": "recent", "type": "view", "options": {} }, doc! { "name": "orders", "type": "collection", "options": {} }],
            vec![],
        );
        let mut changes = vec![
            SchemaChange::CreateIndex { collection: "orders".into(), index: "a".into() },
            SchemaChange::CreateCollection { collection: "recent".into() },
            SchemaChange::DropIndex { collection: "orders".into(), index: "b".into() },
            SchemaChange::CreateCollection { collection: "orders".into() },
        ];
        order(&mut changes, &source);

        assert_eq!(
            changes,
            [
                SchemaChange::CreateCollection { collection: "orders".into() },
                SchemaChange::CreateCollection { collection: "recent".into() },
                SchemaChange::DropIndex { collection: "orders".into(), index: "b".into() },
                SchemaChange::CreateIndex { collection: "orders".into(), index: "a".into() },
            ]
        );

        let read: SchemaChange = serde_json::from_value(serde_json::json!({ "kind": "updateOptions", "collection": "orders", "keys": ["validator"] })).unwrap();
        assert_eq!(read, SchemaChange::UpdateOptions { collection: "orders".into(), keys: vec!["validator".into()] });
    }
}
