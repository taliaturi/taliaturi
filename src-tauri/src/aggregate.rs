use std::time::{Duration, Instant};

use mongodb::bson::{doc, Bson, Document};
use serde::Serialize;
use tauri::State;

use crate::{client_for, server_errors, AppState};

// A preview gives up past this, so that a slow stage doesn't keep the editor waiting.
const PREVIEW_TIME_LIMIT: Duration = Duration::from_secs(10);
const MAX_RESULTS: i64 = 1000;

// Stages that must come first in a pipeline: a preview's sample is taken after them.
const FIRST_ONLY: [&str; 9] = [
    "$search",
    "$searchMeta",
    "$vectorSearch",
    "$geoNear",
    "$collStats",
    "$indexStats",
    "$changeStream",
    "$currentOp",
    "$documents",
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregateResult {
    // In canonical Extended JSON.
    documents: Vec<serde_json::Value>,
    // True when there are more than those returned.
    more: bool,
    millis: u64,
    // The collection a pipeline ending in $out or $merge wrote to.
    written_to: Option<String>,
}

// A pipeline as Extended JSON text: an array of stages, each with one operator.
pub fn parse_pipeline(text: &str) -> Result<Vec<Document>, String> {
    let json: serde_json::Value = serde_json::from_str(text).map_err(|error| format!("The pipeline is not valid: {error}"))?;
    let serde_json::Value::Array(stages) = json else {
        return Err("A pipeline is a list of stages: [ { $match: … }, … ]".to_string());
    };

    stages
        .into_iter()
        .enumerate()
        .map(|(index, stage)| {
            let number = index + 1;
            match Bson::try_from(stage) {
                Ok(Bson::Document(stage)) if stage.len() == 1 && stage.keys().all(|key| key.starts_with('$')) => Ok(stage),
                Ok(Bson::Document(_)) => Err(format!("Stage {number} must have exactly one operator, such as $match")),
                Ok(_) => Err(format!("Stage {number} is not a document")),
                Err(error) => Err(format!("Stage {number} is not valid Extended JSON: {error}")),
            }
        })
        .collect()
}

fn operator(stage: &Document) -> &str {
    stage.keys().next().map(String::as_str).unwrap_or_default()
}

// The collection a pipeline writes to, when it ends with $out or $merge.
pub fn written_collection(stages: &[Document]) -> Option<String> {
    let last = stages.last()?;
    let target = last.get("$out").or_else(|| last.get("$merge"))?;

    match target {
        Bson::String(name) => Some(name.clone()),
        Bson::Document(target) => {
            let coll = target.get_str("coll").or_else(|_| target.get_str("into"));
            match (target.get_str("db"), coll) {
                (Ok(db), Ok(coll)) => Some(format!("{db}.{coll}")),
                (_, Ok(coll)) => Some(coll.to_string()),
                // $merge: { into: { db, coll } }
                _ => target.get_document("into").ok().and_then(|into| {
                    Some(format!("{}.{}", into.get_str("db").ok()?, into.get_str("coll").ok()?))
                }),
            }
        }
        _ => None,
    }
}

// The stages run for a preview: the documents limited to a sample after any stage that must come
// first, and the results to one more than shown, to know whether there are more.
pub fn preview_pipeline(stages: Vec<Document>, sample: Option<i64>, limit: i64) -> Result<Vec<Document>, String> {
    if stages.iter().any(|stage| matches!(operator(stage), "$out" | "$merge")) {
        return Err("Stages that write ($out, $merge) are not run in a preview".to_string());
    }

    let mut pipeline = Vec::with_capacity(stages.len() + 2);
    let mut stages = stages.into_iter().peekable();

    if let Some(sample) = sample {
        if stages.peek().is_some_and(|first| FIRST_ONLY.contains(&operator(first))) {
            pipeline.extend(stages.next());
        }
        pipeline.push(doc! { "$limit": sample.max(1) });
    }

    pipeline.extend(stages);
    pipeline.push(doc! { "$limit": limit.clamp(1, MAX_RESULTS) + 1 });
    Ok(pipeline)
}

async fn run(
    state: &State<'_, AppState>,
    target: (&str, &str, &str),
    pipeline: Vec<Document>,
    limit: Option<i64>,
    time_limit: Option<Duration>,
) -> Result<(Vec<serde_json::Value>, bool, u64), String> {
    let (connection_id, database_name, collection_name) = target;
    let collection = client_for(state, connection_id)?.database(database_name).collection::<Document>(collection_name);
    let started = Instant::now();

    let mut aggregate = collection.aggregate(pipeline).allow_disk_use(true);
    if let Some(time_limit) = time_limit {
        aggregate = aggregate.max_time(time_limit);
    }
    let mut cursor = aggregate.await.map_err(|error| server_errors::describe("run the pipeline", &error))?;

    let mut documents = Vec::new();
    let mut more = false;
    while cursor.advance().await.map_err(|error| server_errors::describe("run the pipeline", &error))? {
        if limit.is_some_and(|limit| documents.len() as i64 >= limit) {
            more = true;
            break;
        }
        let document: Document = cursor.deserialize_current().map_err(|error| server_errors::describe("read a result", &error))?;
        documents.push(Bson::Document(document).into_canonical_extjson());
    }

    Ok((documents, more, started.elapsed().as_millis() as u64))
}

// The first results of a pipeline, on a sample of the collection when asked. Writing stages are refused.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn aggregate_preview(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    pipeline: String,
    sample: Option<i64>,
    limit: i64,
) -> Result<AggregateResult, String> {
    let stages = preview_pipeline(parse_pipeline(&pipeline)?, sample, limit)?;
    let limit = limit.clamp(1, MAX_RESULTS);

    let (documents, more, millis) = run(
        &state,
        (&connection_id, &database_name, &collection_name),
        stages,
        Some(limit),
        Some(PREVIEW_TIME_LIMIT),
    )
    .await
    .map_err(|error| {
        if error.to_lowercase().contains("time limit") || error.to_lowercase().contains("maxtimems") {
            "The preview took more than 10 seconds. Preview on a sample, or narrow the first stages.".to_string()
        } else {
            error
        }
    })?;

    Ok(AggregateResult { documents, more, millis, written_to: None })
}

// Runs a whole pipeline on every document. One that ends with $out or $merge writes, and counts as a write.
#[tauri::command]
pub async fn aggregate_run(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    pipeline: String,
) -> Result<AggregateResult, String> {
    let stages = parse_pipeline(&pipeline)?;
    let written_to = written_collection(&stages);
    if written_to.is_some() {
        crate::environments::ensure_writable(&state, &connection_id)?;
    }

    let (documents, more, millis) =
        run(&state, (&connection_id, &database_name, &collection_name), stages, Some(MAX_RESULTS), None).await?;

    Ok(AggregateResult { documents, more, millis, written_to })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pipelines_are_read_stage_by_stage() {
        let stages = parse_pipeline(r#"[{ "$match": { "status": "new" } }, { "$limit": 5 }]"#).unwrap();
        assert_eq!(stages, [doc! { "$match": { "status": "new" } }, doc! { "$limit": 5 }]);

        assert!(parse_pipeline(r#"{ "$match": {} }"#).unwrap_err().contains("list of stages"));
        assert_eq!(parse_pipeline(r#"[{ "$match": {}, "$limit": 1 }]"#).unwrap_err(), "Stage 1 must have exactly one operator, such as $match");
        assert_eq!(parse_pipeline(r#"[{ "$limit": 1 }, { "status": 1 }]"#).unwrap_err(), "Stage 2 must have exactly one operator, such as $match");
        assert_eq!(parse_pipeline("[1]").unwrap_err(), "Stage 1 is not a document");
        assert!(parse_pipeline("[").is_err());
    }

    #[test]
    fn a_preview_samples_the_documents_and_limits_the_results() {
        let stages = vec![doc! { "$match": { "a": 1 } }];
        assert_eq!(
            preview_pipeline(stages.clone(), Some(1000), 20).unwrap(),
            [doc! { "$limit": 1000_i64 }, doc! { "$match": { "a": 1 } }, doc! { "$limit": 21_i64 }]
        );
        assert_eq!(preview_pipeline(stages, None, 20).unwrap(), [doc! { "$match": { "a": 1 } }, doc! { "$limit": 21_i64 }]);

        // A stage that must come first keeps its place.
        let near = vec![doc! { "$geoNear": { "near": [0, 0], "distanceField": "d" } }, doc! { "$limit": 3 }];
        assert_eq!(preview_pipeline(near, Some(100), 5).unwrap()[1], doc! { "$limit": 100_i64 });

        assert!(preview_pipeline(vec![doc! { "$out": "copy" }], None, 5).is_err());
        assert_eq!(preview_pipeline(vec![], None, 5000).unwrap(), [doc! { "$limit": 1001_i64 }]);
    }

    #[test]
    fn writing_pipelines_say_where_they_write() {
        assert_eq!(written_collection(&[doc! { "$out": "report" }]), Some("report".to_string()));
        assert_eq!(written_collection(&[doc! { "$out": { "db": "archive", "coll": "report" } }]), Some("archive.report".to_string()));
        assert_eq!(written_collection(&[doc! { "$merge": { "into": "totals", "on": "_id" } }]), Some("totals".to_string()));
        assert_eq!(written_collection(&[doc! { "$merge": { "into": { "db": "bi", "coll": "totals" } } }]), Some("bi.totals".to_string()));
        assert_eq!(written_collection(&[doc! { "$merge": "totals" }]), Some("totals".to_string()));
        assert_eq!(written_collection(&[doc! { "$match": {} }]), None);
        assert_eq!(written_collection(&[]), None);
    }
}
