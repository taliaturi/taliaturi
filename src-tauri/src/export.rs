use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{BufWriter, Seek, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use mongodb::{
    bson::{doc, Bson, Document},
    Database,
};
use serde::Serialize;
use tauri::{ipc::Channel, State};
use zip::{write::SimpleFileOptions, ZipWriter};

use crate::{
    server_errors,
    cancellation, client_for,
    clone::{first_batch, index_spec_for_clone},
    AppState,
};

// How often progress is reported while a collection is being written.
const PROGRESS_INTERVAL: u64 = 500;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    // Collection being written, with its position among the ones to export.
    collection: String,
    collection_index: usize,
    collection_count: usize,
    // Documents written so far, across all collections.
    documents: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    collections: usize,
    documents: u64,
    // True when the export was stopped on request; no file is left behind in that case.
    cancelled: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManifestEntry {
    collection: String,
    file: String,
    documents: u64,
    // The collection's options, as listCollections gives them, so that an import creates it alike.
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<serde_json::Value>,
    // Its indexes but the one on _id, as createIndexes takes them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    indexes: Vec<serde_json::Value>,
}

// A view whose documents come from exported collections: only its definition is exported.
#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct ManifestView {
    name: String,
    options: serde_json::Value,
}

// Writes documents as canonical Extended JSON, which keeps every BSON type: one document per line
// (the form mongoimport reads by default), or an indented JSON array when `pretty` is set.
pub(crate) struct JsonSink<W: Write> {
    out: W,
    pretty: bool,
    count: u64,
}

impl<W: Write> JsonSink<W> {
    pub(crate) fn new(mut out: W, pretty: bool) -> std::io::Result<Self> {
        if pretty {
            out.write_all(b"[")?;
        }

        Ok(Self { out, pretty, count: 0 })
    }

    // Documents written so far.
    pub(crate) fn count(&self) -> u64 {
        self.count
    }

    pub(crate) fn write(&mut self, document: Document) -> std::io::Result<()> {
        let json = Bson::Document(document).into_canonical_extjson();

        if self.pretty {
            self.out.write_all(if self.count == 0 { b"\n" } else { b",\n" })?;
            serde_json::to_writer_pretty(&mut self.out, &json)?;
        } else {
            serde_json::to_writer(&mut self.out, &json)?;
            self.out.write_all(b"\n")?;
        }

        self.count += 1;
        Ok(())
    }

    // Returns the writer and how many documents went through it.
    pub(crate) fn finish(mut self) -> std::io::Result<(W, u64)> {
        if self.pretty {
            self.out.write_all(b"\n]\n")?;
        }

        Ok((self.out, self.count))
    }
}

// A file name for a collection that is valid on every platform and unique within the archive.
fn entry_name(collection: &str, used: &mut HashSet<String>) -> String {
    let safe: String = collection
        .chars()
        .map(|character| match character {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            character if character.is_control() => '_',
            character => character,
        })
        .collect();

    let mut name = format!("{safe}.json");
    let mut suffix = 2;

    // Compared without case, since the archive may be unpacked on a case-insensitive file system.
    while !used.insert(name.to_lowercase()) {
        name = format!("{safe} ({suffix}).json");
        suffix += 1;
    }

    name
}

fn manifest(database: &str, pretty: bool, entries: &[ManifestEntry], views: &[ManifestView]) -> serde_json::Value {
    let mut manifest = serde_json::json!({
        "database": database,
        "format": if pretty { "extended-json-array" } else { "extended-json-lines" },
        "collections": entries,
    });
    if !views.is_empty() {
        manifest["views"] = serde_json::json!(views);
    }
    manifest
}

// The listCollections entries of a database, by name.
async fn collection_specs(database: &Database) -> Result<HashMap<String, Document>, String> {
    let reply = database
        .run_command(doc! { "listCollections": 1 })
        .await
        .map_err(|error| crate::server_errors::describe("list the collections", &error))?;

    Ok(first_batch(&reply)?
        .iter()
        .filter_map(Bson::as_document)
        .filter_map(|spec| Some((spec.get_str("name").ok()?.to_string(), spec.clone())))
        .collect())
}

async fn index_specs(database: &Database, collection: &str) -> Result<Vec<serde_json::Value>, String> {
    let reply = database
        .run_command(doc! { "listIndexes": collection })
        .await
        .map_err(|error| crate::server_errors::describe(&format!("list the indexes of {collection}"), &error))?;

    Ok(first_batch(&reply)?
        .iter()
        .filter_map(Bson::as_document)
        .filter_map(index_spec_for_clone)
        .map(|spec| Bson::Document(spec).into_canonical_extjson())
        .collect())
}

// The views that read, directly or through other such views, only from exported collections.
pub(crate) fn views_to_export(specs: &HashMap<String, Document>, collections: &[String]) -> Vec<ManifestView> {
    let mut available: HashSet<String> = collections.iter().cloned().collect();
    let mut views: Vec<(&String, &Document)> = specs
        .iter()
        .filter(|(name, spec)| spec.get_str("type").ok() == Some("view") && !name.starts_with("system."))
        .collect();
    views.sort_by_key(|(name, _)| name.to_string());

    let mut chosen = Vec::new();
    // Views on views come after the ones they read from.
    loop {
        let ready: Vec<usize> = views
            .iter()
            .enumerate()
            .filter(|(_, (_, spec))| {
                spec.get_document("options").and_then(|options| options.get_str("viewOn")).is_ok_and(|on| available.contains(on))
            })
            .map(|(index, _)| index)
            .collect();
        if ready.is_empty() {
            break;
        }
        let mut round: Vec<(&String, &Document)> = ready.into_iter().rev().map(|index| views.remove(index)).collect();
        round.reverse();
        for (name, spec) in round {
            available.insert(name.clone());
            chosen.push(ManifestView {
                name: name.clone(),
                options: Bson::Document(spec.get_document("options").cloned().unwrap_or_default()).into_canonical_extjson(),
            });
        }
    }

    chosen
}

fn io_error(error: impl std::fmt::Display) -> String {
    format!("Failed to write the export: {error}")
}

// The archive is built next to its destination and moved into place only when complete.
pub(crate) fn partial_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".part");
    path.with_file_name(name)
}

fn start_entry<W: Write + Seek>(archive: &mut ZipWriter<W>, name: &str) -> Result<(), String> {
    archive
        .start_file(name, SimpleFileOptions::default().large_file(true).last_modified_time(now_in_zip()))
        .map_err(io_error)
}

// The time each file of the archive is dated with: now, in local time as ZIP keeps it. Without it every
// file would show 1 January 1980 once extracted.
fn now_in_zip() -> zip::DateTime {
    use chrono::{Datelike, Timelike};
    let now = chrono::Local::now();
    zip::DateTime::from_date_and_time(
        now.year().clamp(1980, 2107) as u16,
        now.month() as u8,
        now.day() as u8,
        now.hour() as u8,
        now.minute() as u8,
        now.second() as u8,
    )
    .unwrap_or_default()
}

pub(crate) struct Outcome {
    pub(crate) entries: Vec<ManifestEntry>,
    pub(crate) documents: u64,
    pub(crate) cancelled: bool,
}

pub(crate) async fn write_archive(
    database: &Database,
    collections: &[String],
    pretty: bool,
    file: File,
    cancel: &AtomicBool,
    on_progress: impl Fn(ExportProgress),
) -> Result<Outcome, String> {
    let database_name = database.name();
    let specs = collection_specs(database).await?;
    let mut archive = ZipWriter::new(BufWriter::new(file));
    let mut used = HashSet::new();
    let mut entries = Vec::new();
    let mut documents = 0;

    let progress = |collection: &str, collection_index: usize, documents: u64| {
        on_progress(ExportProgress {
            collection: collection.to_string(),
            collection_index,
            collection_count: collections.len(),
            documents,
        });
    };

    for (index, collection) in collections.iter().enumerate() {
        let name = entry_name(collection, &mut used);
        start_entry(&mut archive, &name)?;
        progress(collection, index, documents);

        let mut cursor = database
            .collection::<Document>(collection)
            .find(doc! {})
            .await
            .map_err(|error| server_errors::describe(&format!("read {collection}"), &error))?;

        let mut sink = JsonSink::new(&mut archive, pretty).map_err(io_error)?;

        while cursor
            .advance()
            .await
            .map_err(|error| server_errors::describe(&format!("read {collection}"), &error))?
        {
            if cancel.load(Ordering::Relaxed) {
                return Ok(Outcome { entries, documents, cancelled: true });
            }

            let document = cursor
                .deserialize_current()
                .map_err(|error| server_errors::describe(&format!("read a document of {collection}"), &error))?;

            sink.write(document).map_err(io_error)?;

            if sink.count % PROGRESS_INTERVAL == 0 {
                progress(collection, index, documents + sink.count);
            }
        }

        let (_, written) = sink.finish().map_err(io_error)?;
        documents += written;
        entries.push(ManifestEntry {
            collection: collection.clone(),
            file: name,
            documents: written,
            options: specs
                .get(collection)
                .and_then(|spec| spec.get_document("options").ok())
                .filter(|options| !options.is_empty())
                .map(|options| Bson::Document(options.clone()).into_canonical_extjson()),
            indexes: index_specs(database, collection).await?,
        });
    }

    start_entry(&mut archive, "export.json")?;
    let views = views_to_export(&specs, collections);
    serde_json::to_writer_pretty(&mut archive, &manifest(database_name, pretty, &entries, &views)).map_err(io_error)?;

    archive
        .finish()
        .map_err(io_error)?
        .into_inner()
        .map_err(io_error)?
        .sync_all()
        .map_err(io_error)?;

    Ok(Outcome { entries, documents, cancelled: false })
}

// Exports whole collections of a database to a ZIP archive with one JSON file per collection.
#[tauri::command]
pub async fn export_database(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collections: Vec<String>,
    path: String,
    pretty: bool,
    // Chosen by the caller, so that it can ask for this export to be cancelled.
    export_id: String,
    on_progress: Channel<ExportProgress>,
) -> Result<ExportSummary, String> {
    if collections.is_empty() {
        return Err("Choose at least one collection to export".to_string());
    }

    let destination = PathBuf::from(&path);
    let partial = partial_path(&destination);
    let file = File::create(&partial).map_err(io_error)?;

    let cancel = cancellation::register(&state, &export_id)?;
    let database = client_for(&state, &connection_id)?.database(&database_name);

    let result = write_archive(&database, &collections, pretty, file, &cancel, |progress| {
        // The frontend may be gone; the export itself doesn't depend on it.
        let _ = on_progress.send(progress);
    })
    .await;

    cancellation::unregister(&state, &export_id);

    match result {
        Ok(outcome) if !outcome.cancelled => {
            fs::rename(&partial, &destination).map_err(io_error)?;

            Ok(ExportSummary { collections: outcome.entries.len(), documents: outcome.documents, cancelled: false })
        }
        other => {
            // Never leave a truncated archive that could be mistaken for a complete one.
            let _ = fs::remove_file(&partial);

            other.map(|outcome| ExportSummary {
                collections: outcome.entries.len(),
                documents: outcome.documents,
                cancelled: true,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::oid::ObjectId;
    use std::io::Read;

    #[test]
    fn only_views_on_exported_collections_go_along() {
        let spec = |name: &str, kind: &str, on: Option<&str>| {
            let options = on.map(|on| doc! { "viewOn": on, "pipeline": [] }).unwrap_or_default();
            (name.to_string(), doc! { "name": name, "type": kind, "options": options })
        };
        let specs: HashMap<String, Document> = [
            spec("orders", "collection", None),
            spec("people", "collection", None),
            spec("recent", "view", Some("orders")),
            spec("recent_big", "view", Some("recent")),
            spec("adults", "view", Some("people")),
        ]
        .into_iter()
        .collect();

        let names: Vec<String> = views_to_export(&specs, &["orders".to_string()]).into_iter().map(|view| view.name).collect();
        assert_eq!(names, ["recent", "recent_big"]);
    }

    fn sample(n: i64) -> Document {
        doc! { "_id": ObjectId::parse_str("507f1f77bcf86cd799439011").unwrap(), "n": n, "tags": ["a"] }
    }

    fn sink_output(pretty: bool, documents: Vec<Document>) -> (String, u64) {
        let mut sink = JsonSink::new(Vec::new(), pretty).unwrap();

        for document in documents {
            sink.write(document).unwrap();
        }

        let (bytes, count) = sink.finish().unwrap();
        (String::from_utf8(bytes).unwrap(), count)
    }

    #[test]
    fn json_lines_have_one_canonical_document_per_line() {
        let (text, count) = sink_output(false, vec![sample(1), sample(2)]);
        let lines: Vec<&str> = text.lines().collect();

        assert_eq!(count, 2);
        assert_eq!(lines.len(), 2);
        assert_eq!(
            lines[0],
            r#"{"_id":{"$oid":"507f1f77bcf86cd799439011"},"n":{"$numberLong":"1"},"tags":["a"]}"#
        );
        assert!(text.ends_with('\n'));
    }

    #[test]
    fn pretty_output_is_a_valid_json_array() {
        let (text, _) = sink_output(true, vec![sample(1), sample(2)]);
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();

        assert_eq!(parsed.as_array().unwrap().len(), 2);
        assert_eq!(parsed[1]["n"]["$numberLong"], "2");
        assert!(text.contains("{\n  \"_id\": {"), "each document should be spread over several lines");
    }

    #[test]
    fn an_empty_collection_is_still_valid_output() {
        assert_eq!(sink_output(false, vec![]), (String::new(), 0));

        let (text, _) = sink_output(true, vec![]);
        assert_eq!(serde_json::from_str::<serde_json::Value>(&text).unwrap(), serde_json::json!([]));
    }

    #[test]
    fn entry_names_are_safe_and_unique() {
        let mut used = HashSet::new();

        assert_eq!(entry_name("orders", &mut used), "orders.json");
        assert_eq!(entry_name("system.profile", &mut used), "system.profile.json");
        assert_eq!(entry_name("a/b:c*?", &mut used), "a_b_c__.json");
        assert_eq!(entry_name("a\\b:c*?", &mut used), "a_b_c__ (2).json");
        assert_eq!(entry_name("Orders", &mut used), "Orders (2).json");
        assert_eq!(entry_name("orders", &mut used), "orders (3).json");
    }

    #[test]
    fn the_partial_file_sits_next_to_the_destination() {
        assert_eq!(partial_path(Path::new("/exports/shop.zip")), Path::new("/exports/shop.zip.part"));
    }

    #[test]
    fn an_archive_can_be_read_back() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("export.zip");

        let mut archive = ZipWriter::new(BufWriter::new(File::create(&path).unwrap()));
        start_entry(&mut archive, "orders.json").unwrap();

        let mut sink = JsonSink::new(&mut archive, false).unwrap();
        sink.write(sample(7)).unwrap();
        let (_, written) = sink.finish().unwrap();

        let entries =
            vec![ManifestEntry {
                collection: "orders".to_string(),
                file: "orders.json".to_string(),
                documents: written,
                options: None,
                indexes: Vec::new(),
            }];
        start_entry(&mut archive, "export.json").unwrap();
        serde_json::to_writer_pretty(&mut archive, &manifest("shop", false, &entries, &[])).unwrap();
        archive.finish().unwrap().into_inner().unwrap().sync_all().unwrap();

        let mut reader = zip::ZipArchive::new(File::open(&path).unwrap()).unwrap();
        let mut orders = String::new();
        reader.by_name("orders.json").unwrap().read_to_string(&mut orders).unwrap();
        let mut exported = String::new();
        reader.by_name("export.json").unwrap().read_to_string(&mut exported).unwrap();

        assert!(orders.contains(r#""n":{"$numberLong":"7"}"#));
        // Dated now, not 1 January 1980.
        let dated = reader.by_name("orders.json").unwrap().last_modified().unwrap();
        assert_eq!(dated.year() as i32, chrono::Datelike::year(&chrono::Local::now()));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&exported).unwrap(),
            serde_json::json!({
                "database": "shop",
                "format": "extended-json-lines",
                "collections": [{ "collection": "orders", "file": "orders.json", "documents": 1 }],
            })
        );
    }
}
