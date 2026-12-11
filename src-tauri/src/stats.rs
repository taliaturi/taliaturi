use mongodb::{
    bson::{doc, Bson, Document},
    Database,
};
use serde::Serialize;
use tauri::State;

use crate::{client_for, indexes::as_number, server_errors, AppState};

// Sizes are in bytes. Anything the server doesn't report for a collection is None.
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionStats {
    documents: Option<f64>,
    data_size: Option<f64>,
    storage_size: Option<f64>,
    average_document_size: Option<f64>,
    index_count: Option<f64>,
    index_size: Option<f64>,
    capped: bool,
    // Limits of a capped collection.
    max_size: Option<f64>,
    max_documents: Option<f64>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionBreakdown {
    name: String,
    // "collection", "view" or "timeseries", as the server names them.
    kind: String,
    // None for views, which hold no data, and for collections whose statistics could not be read.
    stats: Option<CollectionStats>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseStats {
    collections: Option<f64>,
    views: Option<f64>,
    documents: Option<f64>,
    data_size: Option<f64>,
    storage_size: Option<f64>,
    index_count: Option<f64>,
    index_size: Option<f64>,
    // Storage and indexes together.
    total_size: Option<f64>,
    breakdown: Vec<CollectionBreakdown>,
}

fn number(reply: &Document, key: &str) -> Option<f64> {
    reply.get(key).and_then(as_number)
}

// Reads the reply of collStats.
fn collection_stats_from_reply(reply: &Document) -> CollectionStats {
    let capped = reply.get_bool("capped").unwrap_or(false);

    CollectionStats {
        documents: number(reply, "count"),
        data_size: number(reply, "size"),
        storage_size: number(reply, "storageSize"),
        average_document_size: number(reply, "avgObjSize"),
        index_count: number(reply, "nindexes"),
        index_size: number(reply, "totalIndexSize"),
        capped,
        // Servers report zero for "no limit" on some versions.
        max_size: number(reply, "maxSize").filter(|size| capped && *size > 0.0),
        max_documents: number(reply, "max").filter(|max| capped && *max > 0.0),
    }
}

// Reads the reply of dbStats; the breakdown is filled in separately.
fn database_stats_from_reply(reply: &Document) -> DatabaseStats {
    let storage_size = number(reply, "storageSize");
    let index_size = number(reply, "indexSize");

    DatabaseStats {
        collections: number(reply, "collections"),
        views: number(reply, "views"),
        documents: number(reply, "objects"),
        data_size: number(reply, "dataSize"),
        storage_size,
        index_count: number(reply, "indexes"),
        index_size,
        // Older servers don't report the total.
        total_size: number(reply, "totalSize").or_else(|| Some(storage_size? + index_size?)),
        breakdown: Vec::new(),
    }
}

// Largest first, by what they take on disk; collections without statistics and views go last, by name.
fn sort_breakdown(breakdown: &mut [CollectionBreakdown]) {
    let footprint = |entry: &CollectionBreakdown| {
        entry
            .stats
            .as_ref()
            .map(|stats| stats.storage_size.unwrap_or(0.0) + stats.index_size.unwrap_or(0.0))
    };

    breakdown.sort_by(|a, b| match (footprint(a), footprint(b)) {
        (Some(a_size), Some(b_size)) => b_size.total_cmp(&a_size).then_with(|| a.name.cmp(&b.name)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.name.cmp(&b.name),
    });
}

async fn read_collection_stats(database: &Database, collection_name: &str) -> Result<CollectionStats, String> {
    database
        .run_command(doc! { "collStats": collection_name })
        .await
        .map(|reply| collection_stats_from_reply(&reply))
        .map_err(|error| server_errors::describe(&format!("read the statistics of {collection_name}"), &error))
}

#[tauri::command]
pub async fn collection_stats(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
) -> Result<CollectionStats, String> {
    let database = client_for(&state, &connection_id)?.database(&database_name);
    read_collection_stats(&database, &collection_name).await
}

#[tauri::command]
pub async fn database_stats(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
) -> Result<DatabaseStats, String> {
    let database = client_for(&state, &connection_id)?.database(&database_name);

    let reply = database
        .run_command(doc! { "dbStats": 1 })
        .await
        .map_err(|error| server_errors::describe(&format!("read the statistics of {database_name}"), &error))?;

    let mut stats = database_stats_from_reply(&reply);

    // The totals are worth showing even if the collections can't be listed.
    let listed = database
        // One batch large enough for any realistic database.
        .run_command(doc! { "listCollections": 1, "nameOnly": true, "cursor": { "batchSize": 100_000 } })
        .await
        .ok();

    let collections = listed
        .as_ref()
        .and_then(|reply| reply.get_document("cursor").ok())
        .and_then(|cursor| cursor.get_array("firstBatch").ok())
        .into_iter()
        .flatten()
        .filter_map(Bson::as_document)
        .filter_map(|spec| Some((spec.get_str("name").ok()?, spec.get_str("type").unwrap_or("collection"))))
        .filter(|(name, _)| !name.starts_with("system."));

    for (name, kind) in collections {
        let collection = match kind {
            "view" => None,
            _ => read_collection_stats(&database, name).await.ok(),
        };

        stats.breakdown.push(CollectionBreakdown { name: name.to_string(), kind: kind.to_string(), stats: collection });
    }

    // dbStats counts the server's own collections too (system.views, for one), which the breakdown
    // leaves out. When the collections could be listed, the two counts are taken from that list.
    if listed.is_some() {
        let views = stats.breakdown.iter().filter(|entry| entry.kind == "view").count();

        stats.views = Some(views as f64);
        stats.collections = Some((stats.breakdown.len() - views) as f64);
    }

    sort_breakdown(&mut stats.breakdown);

    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_collection_statistics_whatever_the_number_type() {
        let stats = collection_stats_from_reply(&doc! {
            "ns": "shop.orders",
            "count": 1200_i32,
            "size": 3_000_000_000_i64,
            "storageSize": 1_048_576.0,
            "avgObjSize": 2500_i32,
            "nindexes": 3_i32,
            "totalIndexSize": 65536_i64,
            "capped": false,
            "ok": 1.0,
        });

        assert_eq!(
            stats,
            CollectionStats {
                documents: Some(1200.0),
                data_size: Some(3_000_000_000.0),
                storage_size: Some(1_048_576.0),
                average_document_size: Some(2500.0),
                index_count: Some(3.0),
                index_size: Some(65536.0),
                capped: false,
                max_size: None,
                max_documents: None,
            }
        );
    }

    #[test]
    fn reads_the_limits_of_a_capped_collection() {
        let limited = collection_stats_from_reply(&doc! { "capped": true, "maxSize": 104_857_600_i64, "max": 5000_i32 });
        let size_only = collection_stats_from_reply(&doc! { "capped": true, "maxSize": 4096_i32, "max": 0_i32 });
        let not_capped = collection_stats_from_reply(&doc! { "capped": false, "maxSize": 4096_i32, "max": 10_i32 });

        assert_eq!((limited.max_size, limited.max_documents), (Some(104_857_600.0), Some(5000.0)));
        assert_eq!((size_only.max_size, size_only.max_documents), (Some(4096.0), None));
        assert_eq!((not_capped.capped, not_capped.max_size, not_capped.max_documents), (false, None, None));
    }

    #[test]
    fn missing_figures_stay_unknown() {
        assert_eq!(collection_stats_from_reply(&doc! { "ok": 1.0 }), CollectionStats::default());
    }

    #[test]
    fn reads_database_statistics_and_derives_a_missing_total() {
        let modern = database_stats_from_reply(&doc! {
            "collections": 4_i32,
            "views": 1_i32,
            "objects": 9000_i64,
            "dataSize": 5000.0,
            "storageSize": 4000.0,
            "indexes": 7_i32,
            "indexSize": 1000.0,
            "totalSize": 5500.0,
        });
        let older = database_stats_from_reply(&doc! { "storageSize": 4000.0, "indexSize": 1000.0 });
        let empty = database_stats_from_reply(&doc! {});

        assert_eq!(modern.collections, Some(4.0));
        assert_eq!(modern.views, Some(1.0));
        assert_eq!(modern.documents, Some(9000.0));
        assert_eq!(modern.index_count, Some(7.0));
        assert_eq!(modern.total_size, Some(5500.0));
        assert_eq!(older.total_size, Some(5000.0));
        assert_eq!(empty, DatabaseStats::default());
    }

    #[test]
    fn the_breakdown_lists_the_largest_first() {
        let entry = |name: &str, storage: Option<f64>, indexes: Option<f64>, kind: &str| CollectionBreakdown {
            name: name.to_string(),
            kind: kind.to_string(),
            stats: storage.map(|storage_size| CollectionStats {
                storage_size: Some(storage_size),
                index_size: indexes,
                ..CollectionStats::default()
            }),
        };

        let mut breakdown = vec![
            entry("small", Some(10.0), Some(5.0), "collection"),
            entry("zeta_view", None, None, "view"),
            entry("big", Some(900.0), None, "collection"),
            entry("alpha_view", None, None, "view"),
            entry("index_heavy", Some(100.0), Some(950.0), "collection"),
        ];

        sort_breakdown(&mut breakdown);

        assert_eq!(
            breakdown.iter().map(|entry| entry.name.as_str()).collect::<Vec<_>>(),
            ["index_heavy", "big", "small", "alpha_view", "zeta_view"]
        );
    }
}
