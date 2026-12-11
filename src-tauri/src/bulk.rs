use std::time::Duration;

use mongodb::{
    bson::{doc, Bson, Document},
    Collection,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Runtime, State};

use crate::{
    client_for,
    documents::parse_document,
    history::{self, Change, ChangeKind},
    server_errors, AppState,
};

// One change applied to every document a filter matches: set a field, remove it, rename it, or
// convert its type. The same update pipeline serves the preview and the change itself, so what the
// preview shows is what happens.
//
// Before changing anything, the fields the change touches are read from the documents it will
// change; afterwards they are read again. Both are kept in the change history, so that the change can
// be undone document by document, each one only if nothing changed it since.

// Up to this many documents, a change can be undone.
const MAX_UNDOABLE: usize = 10_000;
const SAMPLES: i64 = 5;
const COUNT_TIMEOUT: Duration = Duration::from_secs(10);
// Marks a value that could not be converted; never a real value.
const NOT_CONVERTED: &str = "\u{0}taliaturi:not-converted";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConvertTarget {
    String,
    Int,
    Long,
    Double,
    Decimal,
    Bool,
    Date,
    ObjectId,
}

impl ConvertTarget {
    fn name(self) -> &'static str {
        match self {
            Self::String => "string",
            Self::Int => "int",
            Self::Long => "long",
            Self::Double => "double",
            Self::Decimal => "decimal",
            Self::Bool => "bool",
            Self::Date => "date",
            Self::ObjectId => "objectId",
        }
    }

    // As the type is named everywhere else on screen.
    fn label(self) -> &'static str {
        match self {
            Self::String => "String",
            Self::Int => "Int32",
            Self::Long => "Int64",
            Self::Double => "Double",
            Self::Decimal => "Decimal128",
            Self::Bool => "Boolean",
            Self::Date => "Date",
            Self::ObjectId => "ObjectId",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BulkAction {
    // `value` is Extended JSON text. Unless `add_missing`, documents without the field are left alone.
    SetValue {
        path: String,
        value: String,
        #[serde(default, rename = "addMissing")]
        add_missing: bool,
    },
    RemoveField { path: String },
    RenameField { path: String, to: String },
    ConvertType { path: String, to: ConvertTarget },
}

fn validate_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.starts_with('$') || path.split('.').any(str::is_empty) {
        return Err(format!("\"{path}\" is not a field name that can be changed"));
    }

    if path == "_id" || path.starts_with("_id.") {
        return Err("The _id of a document can't be changed".to_string());
    }

    Ok(())
}

fn validate(action: &BulkAction) -> Result<(), String> {
    match action {
        BulkAction::SetValue { path, .. } | BulkAction::RemoveField { path } | BulkAction::ConvertType { path, .. } => {
            validate_path(path)
        }
        BulkAction::RenameField { path, to } => {
            validate_path(path)?;
            validate_path(to)?;

            let nested = |outer: &str, inner: &str| inner.starts_with(&format!("{outer}."));
            if path == to || nested(path, to) || nested(to, path) {
                return Err("The new name must be a different field, neither inside the old one nor around it".to_string());
            }

            Ok(())
        }
    }
}

// The update pipeline that makes the change.
fn pipeline(action: &BulkAction) -> Result<Vec<Document>, String> {
    validate(action)?;

    Ok(match action {
        BulkAction::SetValue { path, value, .. } => {
            let value = parse_document("value", Some(&format!("{{\"v\": {value}}}")))?
                .and_then(|wrapped| wrapped.get("v").cloned())
                .ok_or_else(|| "Enter the value to set".to_string())?;

            let mut set = Document::new();
            set.insert(path, doc! { "$literal": value });
            vec![doc! { "$set": set }]
        }
        BulkAction::RemoveField { path } => vec![doc! { "$unset": path }],
        BulkAction::RenameField { path, to } => {
            // Moved only where the old field is there, so that a document without it keeps its `to` field.
            let mut set = Document::new();
            set.insert(
                to,
                doc! { "$cond": [{ "$ne": [{ "$type": format!("${path}") }, "missing"] }, format!("${path}"), format!("${to}")] },
            );
            vec![doc! { "$set": set }, doc! { "$unset": path }]
        }
        BulkAction::ConvertType { path, to } => {
            let mut set = Document::new();
            set.insert(path, conversion(path, *to, Bson::String(format!("${path}"))));
            vec![doc! { "$set": set }]
        }
    })
}

// A value that can't be converted is left as it is (`on_error`), and so are null and missing ones.
fn conversion(path: &str, to: ConvertTarget, on_error: Bson) -> Document {
    doc! { "$convert": { "input": format!("${path}"), "to": to.name(), "onError": on_error, "onNull": format!("${path}") } }
}

// The documents a change applies to: those of the filter, less the ones a Set would give a field they lack
// and the ones a conversion would leave as they are.
fn scope(filter: Document, action: &BulkAction) -> Document {
    // A rename, like a set that doesn't add the field, concerns only the documents having the field;
    // a conversion, only those whose value is of another type, null being left as it is.
    let (path, condition) = match action {
        BulkAction::SetValue { path, add_missing: false, .. } | BulkAction::RenameField { path, .. } => {
            (path, doc! { "$exists": true })
        }
        BulkAction::ConvertType { path, to } => (path, doc! { "$exists": true, "$not": { "$type": [to.name(), "null"] } }),
        _ => return filter,
    };

    let mut concerned = Document::new();
    concerned.insert(path, condition);

    if filter.is_empty() {
        concerned
    } else {
        doc! { "$and": [filter, concerned] }
    }
}

// The top-level fields a change touches: the ones read before and after it, and put back by an undo.
fn touched(action: &BulkAction) -> Vec<String> {
    let top = |path: &str| path.split('.').next().unwrap_or(path).to_string();

    let mut fields = match action {
        BulkAction::SetValue { path, .. } | BulkAction::RemoveField { path } | BulkAction::ConvertType { path, .. } => {
            vec![top(path)]
        }
        BulkAction::RenameField { path, to } => vec![top(path), top(to)],
    };

    fields.dedup();
    fields
}

fn describe(action: &BulkAction) -> String {
    match action {
        BulkAction::SetValue { path, .. } => format!("Set {path}"),
        BulkAction::RemoveField { path } => format!("Removed {path}"),
        BulkAction::RenameField { path, to } => format!("Renamed {path} to {to}"),
        BulkAction::ConvertType { path, to } => format!("Converted {path} to {}", to.label()),
    }
}

fn projection(fields: &[String]) -> Document {
    let mut projection = doc! { "_id": 1 };
    for field in fields {
        projection.insert(field, 1);
    }
    projection
}

async fn collect(collection: &Collection<Document>, pipeline: Vec<Document>) -> Result<Vec<Document>, String> {
    let mut cursor = collection
        .aggregate(pipeline)
        .await
        .map_err(|error| server_errors::describe("preview the change", &error))?;
    let mut documents = Vec::new();

    while cursor.advance().await.map_err(|error| server_errors::describe("preview the change", &error))? {
        documents.push(cursor.deserialize_current().map_err(|error| error.to_string())?);
    }

    Ok(documents)
}

fn collection_for(state: &State<AppState>, connection_id: &str, database: &str, collection: &str) -> Result<Collection<Document>, String> {
    Ok(client_for(state, connection_id)?.database(database).collection(collection))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    // The fields the change touches, before and after it, as canonical Extended JSON.
    before: serde_json::Value,
    after: serde_json::Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkPreview {
    matched: u64,
    samples: Vec<Sample>,
    // For a conversion: values that can't be converted and will be left as they are.
    not_converted: Option<u64>,
    // For a Set: documents of the filter without the field, which get it or are left alone.
    missing: Option<u64>,
    undoable: bool,
}

#[tauri::command]
pub async fn preview_bulk_change(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    action: BulkAction,
) -> Result<BulkPreview, String> {
    let filtered = parse_document("filter", filter.as_deref())?.unwrap_or_default();
    let filter = scope(filtered.clone(), &action);
    let stages = pipeline(&action)?;
    let fields = touched(&action);
    let collection = collection_for(&state, &connection_id, &database_name, &collection_name)?;

    // For a Set: how many documents of the filter lack the field, whether they are left alone or get it.
    let missing = match &action {
        BulkAction::SetValue { path, .. } => {
            let mut absent = Document::new();
            absent.insert(path, doc! { "$exists": false });
            let filter = if filtered.is_empty() { absent } else { doc! { "$and": [filtered, absent] } };

            Some(
                collection
                    .count_documents(filter)
                    .max_time(COUNT_TIMEOUT)
                    .await
                    .map_err(|error| server_errors::describe("count the documents", &error))?,
            )
        }
        _ => None,
    };

    let matched = collection
        .count_documents(filter.clone())
        .max_time(COUNT_TIMEOUT)
        .await
        .map_err(|error| server_errors::describe("count the documents", &error))?;

    let first = vec![doc! { "$match": filter.clone() }, doc! { "$sort": { "_id": 1 } }, doc! { "$limit": SAMPLES }];
    let shown = vec![doc! { "$project": projection(&fields) }];

    let before = collect(&collection, [first.clone(), shown.clone()].concat()).await?;
    let after = collect(&collection, [first, stages, shown].concat()).await?;

    let samples = before
        .into_iter()
        .zip(after)
        .map(|(before, after)| Sample {
            before: Bson::Document(before).into_canonical_extjson(),
            after: Bson::Document(after).into_canonical_extjson(),
        })
        .collect();

    let not_converted = match &action {
        BulkAction::ConvertType { path, to } => {
            let mut exists = Document::new();
            exists.insert(path, doc! { "$exists": true });

            let counted = collect(
                &collection,
                vec![
                    doc! { "$match": filter },
                    doc! { "$match": exists },
                    doc! { "$project": { "value": conversion(path, *to, Bson::String(NOT_CONVERTED.to_string())) } },
                    doc! { "$match": { "value": NOT_CONVERTED } },
                    doc! { "$count": "count" },
                ],
            )
            .await?;

            Some(counted.first().and_then(|count| crate::indexes::as_number(count.get("count")?)).unwrap_or(0.0) as u64)
        }
        _ => None,
    };

    Ok(BulkPreview { matched, samples, not_converted, missing, undoable: matched as usize <= MAX_UNDOABLE })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkResult {
    matched: u64,
    modified: u64,
    undoable: bool,
}

async fn read_all(collection: &Collection<Document>, filter: Document, fields: &[String], limit: Option<i64>) -> Result<Vec<Document>, String> {
    let mut find = collection.find(filter).projection(projection(fields)).sort(doc! { "_id": 1 });
    if let Some(limit) = limit {
        find = find.limit(limit);
    }

    let mut cursor = find.await.map_err(|error| server_errors::describe("read the documents", &error))?;
    let mut documents = Vec::new();

    while cursor.advance().await.map_err(|error| server_errors::describe("read the documents", &error))? {
        documents.push(cursor.deserialize_current().map_err(|error| error.to_string())?);
    }

    Ok(documents)
}

#[tauri::command]
pub async fn bulk_change<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    action: BulkAction,
    // Chosen by the caller, so that it can undo this change; one is made up when absent.
    change_id: Option<String>,
) -> Result<BulkResult, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let filter = scope(parse_document("filter", filter.as_deref())?.unwrap_or_default(), &action);
    let stages = pipeline(&action)?;
    let fields = touched(&action);
    let collection = collection_for(&state, &connection_id, &database_name, &collection_name)?;

    // The documents to change, as they are now; one more than can be undone tells when there are too many.
    let before = read_all(&collection, filter.clone(), &fields, Some(MAX_UNDOABLE as i64 + 1)).await?;
    let undoable = before.len() <= MAX_UNDOABLE;

    // Only the documents just read, so that the history holds every one the change touches.
    let scope = if undoable {
        let ids: Vec<Bson> = before.iter().filter_map(|document| document.get("_id").cloned()).collect();
        doc! { "$and": [filter, { "_id": { "$in": ids.clone() } }] }
    } else {
        filter
    };

    let result = collection
        .update_many(scope, stages)
        .await
        .map_err(|error| server_errors::describe("change the documents", &error))?;

    let snapshot = |documents: Vec<Document>| {
        serde_json::json!({ "documents": documents.into_iter().map(|document| Bson::Document(document).into_canonical_extjson()).collect::<Vec<_>>() })
    };

    let after = if undoable {
        let ids: Vec<Bson> = before.iter().filter_map(|document| document.get("_id").cloned()).collect();
        Some(snapshot(read_all(&collection, doc! { "_id": { "$in": ids } }, &fields, None).await?))
    } else {
        None
    };

    let change = Change {
        id: change_id.unwrap_or_else(history::new_id),
        at: history::now(),
        connection_id: connection_id.clone(),
        database: database_name.clone(),
        collection: collection_name.clone(),
        document_id: serde_json::Value::Null,
        kind: ChangeKind::BulkChange,
        path: Some(format!("{} in {} documents", describe(&action), result.modified_count)),
        to: None,
        before: undoable.then(|| snapshot(before)),
        after,
        undone_at: None,
        note: None,
    };
    let _ = history::record(&app, &state, change);

    Ok(BulkResult { matched: result.matched_count, modified: result.modified_count, undoable })
}

fn documents_of(snapshot: &Option<serde_json::Value>) -> Result<Vec<Document>, String> {
    let documents = snapshot
        .as_ref()
        .and_then(|snapshot| snapshot.get("documents"))
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "This change touched too many documents to be undone".to_string())?;

    documents
        .iter()
        .map(|document| match Bson::try_from(document.clone()) {
            Ok(Bson::Document(document)) => Ok(document),
            _ => Err("The history of this change can't be read".to_string()),
        })
        .collect()
}

// Puts back the fields each document had before the change, where they still are as the change
// left them. Returns a note when some documents had changed since and were left alone.
pub async fn reverse(collection: &Collection<Document>, change: &Change) -> Result<Option<String>, String> {
    let before = documents_of(&change.before)?;
    let after = documents_of(&change.after)?;

    let mut restored = 0;
    let mut skipped = 0;

    for left in &after {
        let Some(id) = left.get("_id") else { continue };
        let Some(original) = before.iter().find(|document| document.get("_id") == Some(id)) else { continue };

        let mut filter = doc! { "_id": id.clone() };
        let mut set = Document::new();
        let mut unset = Document::new();

        let fields = original.keys().chain(left.keys()).filter(|field| field.as_str() != "_id");
        let mut seen = Vec::new();

        for field in fields {
            if seen.contains(field) {
                continue;
            }
            seen.push(field.clone());

            match left.get(field) {
                Some(value) => filter.insert(field, doc! { "$eq": value.clone() }),
                None => filter.insert(field, doc! { "$exists": false }),
            };

            match original.get(field) {
                Some(value) => set.insert(field, value.clone()),
                None => unset.insert(field, ""),
            };
        }

        let mut update = Document::new();
        if !set.is_empty() {
            update.insert("$set", set);
        }
        if !unset.is_empty() {
            update.insert("$unset", unset);
        }
        if update.is_empty() {
            continue;
        }

        let result = collection
            .update_one(filter, update)
            .await
            .map_err(|error| server_errors::describe("undo", &error))?;

        if result.matched_count == 1 {
            restored += 1;
        } else {
            skipped += 1;
        }
    }

    Ok((skipped > 0).then(|| {
        format!("Put back {restored} documents. {skipped} had been changed again since, or deleted, and were left as they are.")
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(path: &str, value: &str) -> BulkAction {
        BulkAction::SetValue { path: path.to_string(), value: value.to_string(), add_missing: false }
    }

    #[test]
    fn each_action_becomes_an_update_pipeline() {
        assert_eq!(pipeline(&set("status", r#""paid""#)).unwrap(), [doc! { "$set": { "status": { "$literal": "paid" } } }]);
        assert_eq!(
            pipeline(&set("total", r#"{"$numberLong": "5"}"#)).unwrap(),
            [doc! { "$set": { "total": { "$literal": 5_i64 } } }]
        );
        assert_eq!(pipeline(&BulkAction::RemoveField { path: "coupon".into() }).unwrap(), [doc! { "$unset": "coupon" }]);
        assert_eq!(
            pipeline(&BulkAction::RenameField { path: "name".into(), to: "fullName".into() }).unwrap(),
            [
                doc! { "$set": { "fullName": { "$cond": [{ "$ne": [{ "$type": "$name" }, "missing"] }, "$name", "$fullName"] } } },
                doc! { "$unset": "name" },
            ]
        );
        assert_eq!(
            pipeline(&BulkAction::ConvertType { path: "total".into(), to: ConvertTarget::Int }).unwrap(),
            [doc! { "$set": { "total": { "$convert": { "input": "$total", "to": "int", "onError": "$total", "onNull": "$total" } } } }]
        );
    }

    #[test]
    fn unsafe_changes_are_refused() {
        assert!(pipeline(&set("_id", "1")).is_err());
        assert!(pipeline(&set("$where", "1")).is_err());
        assert!(pipeline(&set("a..b", "1")).is_err());
        assert!(pipeline(&set("status", "not json")).is_err());
        assert!(pipeline(&BulkAction::RenameField { path: "a".into(), to: "a".into() }).is_err());
        assert!(pipeline(&BulkAction::RenameField { path: "a".into(), to: "a.b".into() }).is_err());
        assert!(pipeline(&BulkAction::RenameField { path: "a.b".into(), to: "a".into() }).is_err());
        assert!(pipeline(&BulkAction::RenameField { path: "ab".into(), to: "a".into() }).is_ok());
    }

    #[test]
    fn a_set_leaves_documents_without_the_field_alone_unless_asked() {
        assert_eq!(scope(doc! {}, &set("a.b", "1")), doc! { "a.b": { "$exists": true } });
        assert_eq!(
            scope(doc! {}, &BulkAction::RenameField { path: "a".into(), to: "b".into() }),
            doc! { "a": { "$exists": true } }
        );
        assert_eq!(
            scope(doc! { "status": "old" }, &set("x", "1")),
            doc! { "$and": [{ "status": "old" }, { "x": { "$exists": true } }] }
        );

        let adding = BulkAction::SetValue { path: "x".into(), value: "1".into(), add_missing: true };
        assert_eq!(scope(doc! { "status": "old" }, &adding), doc! { "status": "old" });
        assert_eq!(scope(doc! {}, &BulkAction::RemoveField { path: "x".into() }), doc! {});

        let read: BulkAction = serde_json::from_value(serde_json::json!({"kind": "setValue", "path": "x", "value": "1"})).unwrap();
        assert!(matches!(read, BulkAction::SetValue { add_missing: false, .. }));
    }

    #[test]
    fn a_conversion_is_described_with_the_type_named_as_on_screen() {
        assert_eq!(describe(&BulkAction::ConvertType { path: "age".into(), to: ConvertTarget::Int }), "Converted age to Int32");
    }

    #[test]
    fn a_conversion_concerns_only_values_of_another_type() {
        assert_eq!(
            scope(doc! { "status": "old" }, &BulkAction::ConvertType { path: "age".into(), to: ConvertTarget::Int }),
            doc! { "$and": [{ "status": "old" }, { "age": { "$exists": true, "$not": { "$type": ["int", "null"] } } }] }
        );
    }

    #[test]
    fn whole_top_level_fields_are_kept_for_an_undo() {
        assert_eq!(touched(&set("customer.email", "1")), ["customer"]);
        assert_eq!(touched(&BulkAction::RenameField { path: "a.b".into(), to: "c".into() }), ["a", "c"]);
        assert_eq!(touched(&BulkAction::RenameField { path: "a.b".into(), to: "a.c".into() }), ["a"]);
    }

    #[test]
    fn actions_arrive_tagged_by_kind() {
        let action: BulkAction = serde_json::from_value(serde_json::json!({"kind": "convertType", "path": "x", "to": "objectId"})).unwrap();
        assert!(matches!(action, BulkAction::ConvertType { to: ConvertTarget::ObjectId, .. }));
    }
}
