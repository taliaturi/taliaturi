use mongodb::bson::{doc, Bson, Document};
use serde::Serialize;
use tauri::State;

use crate::{client_for, documents::parse_document, indexes::as_number, AppState};

// Running the query to measure it stops after this; the plan alone is then given.
const EXECUTION_LIMIT_MS: i64 = 5_000;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsedIndex {
    name: String,
    // The index's key pattern, in canonical Extended JSON; null when the plan gives it only as text.
    keys: serde_json::Value,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Measured {
    returned: u64,
    keys_examined: u64,
    documents_examined: u64,
    millis: u64,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueryPlan {
    // The stages of the plan the server chose, in the order they were found, each once.
    stages: Vec<String>,
    indexes: Vec<UsedIndex>,
    // Reads every document of the collection.
    collection_scan: bool,
    // Sorts the documents itself, rather than reading them in order from an index.
    in_memory_sort: bool,
    // Goes straight to one document by its _id.
    by_id: bool,
    // Present when the query was run to measure it.
    measured: Option<Measured>,
}

fn children(node: &Document) -> Vec<&Document> {
    let mut found = Vec::new();

    for key in ["inputStage", "queryPlan", "winningPlan", "outerStage", "innerStage", "thenStage", "elseStage"] {
        if let Ok(child) = node.get_document(key) {
            found.push(child);
        }
    }

    for key in ["inputStages", "shards"] {
        if let Ok(list) = node.get_array(key) {
            found.extend(list.iter().filter_map(Bson::as_document));
        }
    }

    found
}

fn visit(node: &Document, plan: &mut QueryPlan) {
    if let Ok(stage) = node.get_str("stage") {
        if !plan.stages.iter().any(|known| known == stage) {
            plan.stages.push(stage.to_string());
        }

        match stage {
            "COLLSCAN" => plan.collection_scan = true,
            "SORT" => plan.in_memory_sort = true,
            "IDHACK" | "EXPRESS_IXSCAN" if is_id_lookup(node) => plan.by_id = true,
            _ => {}
        }

        if let Ok(name) = node.get_str("indexName") {
            // Express plans (MongoDB 8) give the key pattern as text.
            let keys = match node.get_document("keyPattern") {
                Ok(keys) => Bson::Document(keys.clone()).into_canonical_extjson(),
                Err(_) => serde_json::Value::Null,
            };

            if !plan.indexes.iter().any(|index| index.name == name) {
                plan.indexes.push(UsedIndex { name: name.to_string(), keys });
            }
        }
    }

    for child in children(node) {
        visit(child, plan);
    }
}

fn is_id_lookup(node: &Document) -> bool {
    node.get_str("stage").ok() == Some("IDHACK")
        || node.get_str("indexName").ok() == Some("_id_")
        || node.get_document("keyPattern").map(|keys| keys.keys().eq(["_id"])).unwrap_or(false)
}

fn count(document: &Document, key: &str) -> u64 {
    document.get(key).and_then(as_number).unwrap_or(0.0) as u64
}

pub(crate) fn plan_from_explain(explained: &Document) -> QueryPlan {
    let mut plan = QueryPlan {
        stages: Vec::new(),
        indexes: Vec::new(),
        collection_scan: false,
        in_memory_sort: false,
        by_id: false,
        measured: None,
    };

    if let Ok(planner) = explained.get_document("queryPlanner") {
        if let Ok(winning) = planner.get_document("winningPlan") {
            visit(winning, &mut plan);
        }
    }

    plan.measured = explained.get_document("executionStats").ok().map(|stats| Measured {
        returned: count(stats, "nReturned"),
        keys_examined: count(stats, "totalKeysExamined"),
        documents_examined: count(stats, "totalDocsExamined"),
        millis: count(stats, "executionTimeMillis"),
    });

    plan
}

fn explain_command(collection: &str, filter: Document, sort: Document, limit: i64, measure: bool) -> Document {
    let mut find = doc! { "find": collection, "filter": filter };

    if !sort.is_empty() {
        find.insert("sort", sort);
    }
    if limit > 0 {
        find.insert("limit", limit);
    }
    if measure {
        find.insert("maxTimeMS", EXECUTION_LIMIT_MS);
    }

    doc! { "explain": find, "verbosity": if measure { "executionStats" } else { "queryPlanner" } }
}

// How the server runs a filter and sort: which index it uses, if any, and whether it sorts in memory.
// With `measure`, the query is run to count what it reads; past a few seconds only the plan is given.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn explain_filter(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    sort: Option<String>,
    limit: i64,
    measure: bool,
) -> Result<QueryPlan, String> {
    let filter = parse_document("filter", filter.as_deref())?.unwrap_or_default();
    let sort = parse_document("sort", sort.as_deref())?.unwrap_or_default();
    let database = client_for(&state, &connection_id)?.database(&database_name);

    let run = |measure: bool| database.run_command(explain_command(&collection_name, filter.clone(), sort.clone(), limit, measure));

    let explained = match measure {
        true => match run(true).await {
            Ok(explained) => explained,
            Err(_) => run(false).await.map_err(|error| crate::server_errors::describe("explain the query", &error))?,
        },
        false => run(false).await.map_err(|error| crate::server_errors::describe("explain the query", &error))?,
    };

    Ok(plan_from_explain(&explained))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_classic_plan_names_its_index_and_sort() {
        let explained = doc! {
            "queryPlanner": { "winningPlan": {
                "stage": "SORT",
                "inputStage": { "stage": "FETCH", "inputStage": { "stage": "IXSCAN", "indexName": "status_1", "keyPattern": { "status": 1 } } },
            } },
            "executionStats": { "nReturned": 20, "totalKeysExamined": 120, "totalDocsExamined": 120, "executionTimeMillis": 3 },
        };
        let plan = plan_from_explain(&explained);

        assert_eq!(plan.stages, ["SORT", "FETCH", "IXSCAN"]);
        assert!(plan.in_memory_sort && !plan.collection_scan && !plan.by_id);
        assert_eq!(plan.indexes, [UsedIndex { name: "status_1".to_string(), keys: serde_json::json!({ "status": { "$numberInt": "1" } }) }]);
        assert_eq!(plan.measured, Some(Measured { returned: 20, keys_examined: 120, documents_examined: 120, millis: 3 }));
    }

    #[test]
    fn newer_and_sharded_plans_are_read_through() {
        let explained = doc! { "queryPlanner": { "winningPlan": {
            "stage": "SHARD_MERGE",
            "shards": [
                { "winningPlan": { "queryPlan": { "stage": "COLLSCAN" } } },
                { "winningPlan": { "queryPlan": { "stage": "OR", "inputStages": [{ "stage": "IXSCAN", "indexName": "a_1", "keyPattern": { "a": 1 } }, { "stage": "IXSCAN", "indexName": "b_1", "keyPattern": { "b": 1 } }] } } },
            ],
        } } };
        let plan = plan_from_explain(&explained);

        assert!(plan.collection_scan);
        assert_eq!(plan.indexes.len(), 2);
        assert_eq!(plan.measured, None);
    }

    #[test]
    fn a_lookup_by_id_is_recognised() {
        let old = plan_from_explain(&doc! { "queryPlanner": { "winningPlan": { "stage": "IDHACK" } } });
        let express = plan_from_explain(&doc! { "queryPlanner": { "winningPlan": { "stage": "EXPRESS_IXSCAN", "indexName": "_id_", "keyPattern": "{ _id: 1 }" } } });

        assert!(old.by_id && express.by_id);
        assert_eq!(express.indexes, [UsedIndex { name: "_id_".to_string(), keys: serde_json::Value::Null }]);
    }

    #[test]
    fn the_command_measures_only_when_asked() {
        let measured = explain_command("orders", doc! { "a": 1 }, doc! { "b": -1 }, 50, true);
        let planned = explain_command("orders", doc! {}, doc! {}, 0, false);

        assert_eq!(measured.get_str("verbosity").ok(), Some("executionStats"));
        assert_eq!(measured.get_document("explain").unwrap().get_i64("maxTimeMS").ok(), Some(EXECUTION_LIMIT_MS));
        assert_eq!(planned.get_document("explain").unwrap(), &doc! { "find": "orders", "filter": {} });
        assert_eq!(planned.get_str("verbosity").ok(), Some("queryPlanner"));
    }
}
