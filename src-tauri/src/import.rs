use std::{
    collections::HashSet,
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    sync::atomic::{AtomicBool, Ordering},
};

use mongodb::{
    bson::{doc, Bson, Document},
    Database,
};
use serde::Serialize;
use tauri::{ipc::Channel, State};
use zip::ZipArchive;

use crate::{cancellation, client_for, clone::validate_database_name, server_errors, AppState};

// Documents sent to the server per insert.
const BATCH_SIZE: usize = 1000;
const MANIFEST: &str = "export.json";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveCollection {
    collection: String,
    // Known only for archives that carry a manifest.
    documents: Option<u64>,
    // How many indexes the archive holds for it, to be created after its documents.
    indexes: usize,
    #[serde(skip)]
    file: String,
    // Its options and indexes, from archives exported with them.
    #[serde(skip)]
    options: Document,
    #[serde(skip)]
    index_specs: Vec<Document>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveView {
    name: String,
    // The collection or view it reads from.
    view_on: String,
    #[serde(skip)]
    options: Document,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveInfo {
    // The database the archive was exported from, when it says so.
    database: Option<String>,
    collections: Vec<ArchiveCollection>,
    // Views defined in the archive, in the order they can be created.
    views: Vec<ArchiveView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgress {
    collection: String,
    collection_index: usize,
    collection_count: usize,
    // Documents imported so far, across all collections.
    documents: u64,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    // Collections fully imported.
    collections: usize,
    documents: u64,
    // Collections left untouched because they already existed.
    skipped: Vec<String>,
    // Indexes created, and those the server refused, each with the reason.
    indexes: usize,
    index_failures: Vec<String>,
    // Views created, and those that couldn't be, each with the reason.
    views: Vec<String>,
    view_failures: Vec<String>,
    // True when the import was stopped on request. Collections imported before that are kept.
    cancelled: bool,
}

fn read_error(error: impl std::fmt::Display) -> String {
    format!("Failed to read the archive: {error}")
}

fn open_archive(path: &str) -> Result<ZipArchive<File>, String> {
    ZipArchive::new(File::open(path).map_err(read_error)?).map_err(read_error)
}

// What the archive holds: taken from its manifest when there is one, otherwise every JSON file
// in it counts as a collection named after the file.
fn describe<R: Read + Seek>(archive: &mut ZipArchive<R>) -> Result<ArchiveInfo, String> {
    let files: HashSet<String> = archive.file_names().map(str::to_string).collect();

    let manifest: Option<serde_json::Value> = match archive.by_name(MANIFEST) {
        Ok(entry) => Some(serde_json::from_reader(entry).map_err(|error| format!("The archive's {MANIFEST} is not valid: {error}"))?),
        Err(_) => None,
    };

    if let Some(manifest) = manifest {
        let collections = manifest["collections"]
            .as_array()
            .map(|collections| {
                collections
                    .iter()
                    .filter_map(|entry| {
                        let file = entry["file"].as_str()?;
                        let index_specs: Vec<Document> = entry["indexes"]
                            .as_array()
                            .map(|specs| specs.iter().filter_map(|spec| as_document(spec.clone())).collect())
                            .unwrap_or_default();

                        Some(ArchiveCollection {
                            collection: entry["collection"].as_str()?.to_string(),
                            documents: entry["documents"].as_u64(),
                            indexes: index_specs.len(),
                            file: file.to_string(),
                            options: as_document(entry["options"].clone()).unwrap_or_default(),
                            index_specs,
                        })
                    })
                    // A manifest can't be trusted further than the files that are really there.
                    .filter(|entry| files.contains(&entry.file))
                    .collect()
            })
            .unwrap_or_default();

        let views = manifest["views"]
            .as_array()
            .map(|views| {
                views
                    .iter()
                    .filter_map(|view| {
                        let options = as_document(view["options"].clone())?;
                        Some(ArchiveView {
                            name: view["name"].as_str()?.to_string(),
                            view_on: options.get_str("viewOn").ok()?.to_string(),
                            options,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        return Ok(ArchiveInfo { database: manifest["database"].as_str().map(str::to_string), collections, views });
    }

    let mut collections: Vec<ArchiveCollection> = files
        .iter()
        .filter(|file| !file.contains('/') && !file.contains('\\'))
        .filter_map(|file| {
            Some(ArchiveCollection {
                collection: file.strip_suffix(".json")?.to_string(),
                documents: None,
                indexes: 0,
                file: file.clone(),
                options: Document::new(),
                index_specs: Vec::new(),
            })
        })
        .collect();

    collections.sort_by(|a, b| a.collection.cmp(&b.collection));

    Ok(ArchiveInfo { database: None, collections, views: Vec::new() })
}

fn as_document(json: serde_json::Value) -> Option<Document> {
    match Bson::try_from(json).ok()? {
        Bson::Document(document) => Some(document),
        _ => None,
    }
}

// Splits a JSON array of objects into the text of each object, without holding the whole array in memory.
struct ArrayElements<R: BufRead> {
    bytes: io::Bytes<R>,
    done: bool,
}

impl<R: BufRead> ArrayElements<R> {
    // `input` must be positioned right after the opening bracket.
    fn new(input: R) -> Self {
        Self { bytes: input.bytes(), done: false }
    }

    fn read_element(&mut self) -> Result<Option<String>, String> {
        let mut element = Vec::new();
        let mut depth = 0_u32;
        let mut in_string = false;
        let mut escaped = false;

        loop {
            let byte = match self.bytes.next() {
                Some(byte) => byte.map_err(read_error)?,
                None => return Err("The file ends in the middle of a JSON array".to_string()),
            };

            if depth == 0 {
                match byte {
                    b'{' => {}
                    b']' => return Ok(None),
                    b',' => continue,
                    byte if byte.is_ascii_whitespace() => continue,
                    _ => return Err("Expected a JSON array of documents".to_string()),
                }
            }

            element.push(byte);

            if in_string {
                match byte {
                    _ if escaped => escaped = false,
                    b'\\' => escaped = true,
                    b'"' => in_string = false,
                    _ => {}
                }
            } else {
                match byte {
                    b'"' => in_string = true,
                    b'{' | b'[' => depth += 1,
                    b'}' | b']' => depth -= 1,
                    _ => {}
                }

                if depth == 0 {
                    return String::from_utf8(element).map(Some).map_err(read_error);
                }
            }
        }
    }
}

impl<R: BufRead> Iterator for ArrayElements<R> {
    type Item = Result<String, String>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.done {
            return None;
        }

        let element = self.read_element().transpose();
        // An error or the closing bracket both end the iteration.
        self.done = !matches!(element, Some(Ok(_)));
        element
    }
}

fn parse_document(text: &str) -> Result<Document, String> {
    let json: serde_json::Value = serde_json::from_str(text).map_err(|error| format!("Invalid JSON: {error}"))?;

    match Bson::try_from(json).map_err(|error| format!("Invalid Extended JSON: {error}"))? {
        Bson::Document(document) => Ok(document),
        _ => Err("Expected a document".to_string()),
    }
}

// The documents of one exported file, in either of the two layouts an export can have:
// one document per line, or a JSON array. Which one is told from the first character.
pub(crate) fn documents<R: BufRead + 'static>(mut input: R) -> Result<Box<dyn Iterator<Item = Result<Document, String>> + Send>, String>
where
    R: Send,
{
    let first = loop {
        let buffer = input.fill_buf().map_err(read_error)?;

        match buffer.first() {
            None => break None,
            Some(byte) if byte.is_ascii_whitespace() => input.consume(1),
            Some(byte) => break Some(*byte),
        }
    };

    Ok(match first {
        None => Box::new(std::iter::empty()),
        Some(b'[') => {
            input.consume(1);
            Box::new(ArrayElements::new(input).map(|element| parse_document(&element?)))
        }
        Some(_) => Box::new(
            input
                .lines()
                .map(|line| line.map_err(read_error))
                .filter(|line| !matches!(line, Ok(line) if line.trim().is_empty()))
                .map(|line| parse_document(&line?)),
        ),
    })
}

// Unpacks one entry to a temporary file, so that it can be read back without keeping the archive
// borrowed while documents are being sent to the server.
fn extract<R: Read + Seek>(archive: &mut ZipArchive<R>, file: &str) -> Result<File, String> {
    let mut entry = archive.by_name(file).map_err(read_error)?;
    let mut extracted = tempfile::tempfile().map_err(read_error)?;

    io::copy(&mut entry, &mut extracted).map_err(read_error)?;
    extracted.seek(SeekFrom::Start(0)).map_err(read_error)?;

    Ok(extracted)
}

pub(crate) fn validate_collection_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.contains('$') || name.contains('\0') || name.starts_with("system.") {
        return Err(format!("\"{name}\" is not a valid collection name"));
    }

    Ok(())
}

// Lists what an export archive contains, without importing anything.
#[tauri::command]
pub fn inspect_archive(path: String) -> Result<ArchiveInfo, String> {
    describe(&mut open_archive(&path)?)
}

// Inserts every document; returns how many, or None when cancelled.
async fn insert_documents(
    target: &Database,
    name: &str,
    file: File,
    cancel: &AtomicBool,
    mut report: impl FnMut(u64),
) -> Result<Option<u64>, String> {
    let collection = target.collection::<Document>(name);
    let mut source = documents(BufReader::new(file))?;
    let mut imported = 0_u64;
    let mut batch = Vec::with_capacity(BATCH_SIZE);

    loop {
        let next = source.next().transpose().map_err(|error| format!("{name}: {error}"))?;
        let more = next.is_some();
        batch.extend(next);

        if batch.len() == BATCH_SIZE || (!more && !batch.is_empty()) {
            if cancel.load(Ordering::Relaxed) {
                return Ok(None);
            }

            imported += batch.len() as u64;
            collection
                .insert_many(batch.drain(..))
                .await
                .map_err(|error| crate::server_errors::describe(&format!("write to {name}"), &error))?;
            report(imported);
        }

        if !more {
            break;
        }
    }

    Ok(Some(imported))
}

// Imports collections of an export archive into a database, creating it if needed.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn import_database(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
    target_name: String,
    collections: Vec<String>,
    // What to do with a collection that already exists: delete it first, or leave it and skip the import.
    replace_existing: bool,
    // Views of the archive to create where no collection or view has their name; none creates them all.
    views: Option<Vec<String>>,
    // Chosen by the caller, so that it can ask for this import to be cancelled.
    operation_id: String,
    on_progress: Channel<ImportProgress>,
) -> Result<ImportSummary, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let target_name = target_name.trim();
    validate_database_name(target_name)?;

    if collections.is_empty() {
        return Err("Choose at least one collection to import".to_string());
    }

    let mut archive = open_archive(&path)?;
    let info = describe(&mut archive)?;
    let target = client_for(&state, &connection_id)?.database(target_name);

    let existing: HashSet<String> = target
        .list_collection_names()
        .await
        .map_err(|error| server_errors::describe(&format!("list the collections of {target_name}"), &error))?
        .into_iter()
        .collect();

    let cancel = cancellation::register(&state, &operation_id)?;
    let mut summary = ImportSummary::default();
    let mut failure = None;

    for (index, name) in collections.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            summary.cancelled = true;
            break;
        }

        let progress = |documents: u64| {
            // The frontend may be gone; the import itself doesn't depend on it.
            let _ = on_progress.send(ImportProgress {
                collection: name.clone(),
                collection_index: index,
                collection_count: collections.len(),
                documents,
            });
        };

        progress(summary.documents);

        // Everything up to here leaves the target as it was, unless the user asked to replace
        // the collection; nothing has been written yet.
        let prepared: Result<Option<File>, String> = async {
            validate_collection_name(name)?;

            let entry = info
                .collections
                .iter()
                .find(|entry| &entry.collection == name)
                .ok_or_else(|| format!("The archive has no collection named {name}"))?;

            if existing.contains(name) {
                if !replace_existing {
                    return Ok(None);
                }

                target
                    .collection::<Document>(name)
                    .drop()
                    .await
                    .map_err(|error| server_errors::describe(&format!("replace {name}"), &error))?;
            }

            let file = extract(&mut archive, &entry.file)?;

            // Created first, with the options it was exported with, so that an empty one exists too.
            let mut create = doc! { "create": name };
            create.extend(entry.options.clone());
            target
                .run_command(create)
                .await
                .map_err(|error| crate::server_errors::describe(&format!("create {name}"), &error))?;

            Ok(Some(file))
        }
        .await;

        let file = match prepared {
            Ok(Some(file)) => file,
            Ok(None) => {
                summary.skipped.push(name.clone());
                continue;
            }
            Err(error) => {
                failure = Some(error);
                break;
            }
        };

        let before = summary.documents;

        match insert_documents(&target, name, file, &cancel, |imported| progress(before + imported)).await {
            Ok(Some(imported)) => {
                summary.documents += imported;
                summary.collections += 1;

                // Built once the documents are in, which is quicker than keeping them up to date.
                let specs = info
                    .collections
                    .iter()
                    .find(|entry| &entry.collection == name)
                    .map(|entry| entry.index_specs.clone())
                    .unwrap_or_default();
                for spec in specs {
                    let index = spec.get_str("name").unwrap_or("an index").to_string();
                    match target.run_command(doc! { "createIndexes": name, "indexes": [spec] }).await {
                        Ok(_) => summary.indexes += 1,
                        Err(error) => summary
                            .index_failures
                            .push(format!("{name}.{index}: {}", crate::server_errors::describe("create the index", &error))),
                    }
                }
            }
            interrupted => {
                // From here the collection is this import's own: it was absent or has just been replaced.
                // Don't leave it holding only part of its documents.
                let _ = target.collection::<Document>(name).drop().await;

                match interrupted {
                    Err(error) => failure = Some(format!("{error}. The incomplete collection {name} was removed.")),
                    _ => summary.cancelled = true,
                }

                break;
            }
        }
    }

    if failure.is_none() && !summary.cancelled {
        create_views(&target, &info.views, views.as_deref(), &mut summary).await;
    }

    cancellation::unregister(&state, &operation_id);

    match failure {
        Some(error) => Err(error),
        None => Ok(summary),
    }
}

// Creates the chosen views whose name is free and whose source is now there.
async fn create_views(target: &Database, views: &[ArchiveView], chosen: Option<&[String]>, summary: &mut ImportSummary) {
    let Ok(names) = target.list_collection_names().await else { return };
    let mut present: HashSet<String> = names.into_iter().collect();

    for view in views {
        if chosen.is_some_and(|chosen| !chosen.contains(&view.name)) || present.contains(&view.name) {
            continue;
        }
        if !present.contains(&view.view_on) {
            summary.view_failures.push(format!("{}: {} is not in the database", view.name, view.view_on));
            continue;
        }

        let mut create = doc! { "create": &view.name };
        create.extend(view.options.clone());
        match target.run_command(create).await {
            Ok(_) => {
                present.insert(view.name.clone());
                summary.views.push(view.name.clone());
            }
            Err(error) => summary
                .view_failures
                .push(format!("{}: {}", view.name, crate::server_errors::describe("create the view", &error))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    use zip::{write::SimpleFileOptions, ZipWriter};

    fn archive(files: &[(&str, &str)]) -> ZipArchive<Cursor<Vec<u8>>> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));

        for (name, content) in files {
            writer.start_file(*name, SimpleFileOptions::default()).unwrap();
            writer.write_all(content.as_bytes()).unwrap();
        }

        ZipArchive::new(writer.finish().unwrap()).unwrap()
    }

    fn read_all(text: &str) -> Result<Vec<Document>, String> {
        documents(Cursor::new(text.as_bytes().to_vec()))?.collect()
    }

    fn entry(collection: &str, file: &str, documents: Option<u64>) -> ArchiveCollection {
        ArchiveCollection {
            collection: collection.to_string(),
            documents,
            indexes: 0,
            file: file.to_string(),
            options: Document::new(),
            index_specs: Vec::new(),
        }
    }

    #[test]
    fn an_archive_with_a_manifest_is_described_by_it() {
        let manifest = r#"{
            "database": "shop",
            "format": "extended-json-lines",
            "collections": [
                { "collection": "a/b", "file": "a_b.json", "documents": 2 },
                { "collection": "orders", "file": "orders.json", "documents": 5 },
                { "collection": "ghost", "file": "ghost.json", "documents": 1 }
            ]
        }"#;

        let info = describe(&mut archive(&[("a_b.json", ""), ("orders.json", ""), (MANIFEST, manifest)])).unwrap();

        assert_eq!(
            info,
            ArchiveInfo {
                database: Some("shop".to_string()),
                // "ghost" is listed but its file is missing, so it can't be offered.
                collections: vec![entry("a/b", "a_b.json", Some(2)), entry("orders", "orders.json", Some(5))],
                views: Vec::new(),
            }
        );
    }

    #[test]
    fn an_archive_without_a_manifest_offers_its_json_files() {
        let info = describe(&mut archive(&[("zeta.json", ""), ("notes.txt", ""), ("alpha.json", ""), ("sub/x.json", "")]))
            .unwrap();

        assert_eq!(
            info,
            ArchiveInfo {
                database: None,
                collections: vec![entry("alpha", "alpha.json", None), entry("zeta", "zeta.json", None)],
                views: Vec::new(),
            }
        );
    }

    #[test]
    fn a_manifest_can_carry_options_indexes_and_views() {
        let manifest = r#"{
            "database": "shop",
            "collections": [{
                "collection": "orders", "file": "orders.json", "documents": 1,
                "options": { "validator": { "total": { "$type": "number" } } },
                "indexes": [{ "key": { "email": { "$numberInt": "1" } }, "name": "email_1", "unique": true }]
            }],
            "views": [{ "name": "recent", "options": { "viewOn": "orders", "pipeline": [] } }, { "name": "broken", "options": {} }]
        }"#;
        let info = describe(&mut archive(&[("orders.json", ""), (MANIFEST, manifest)])).unwrap();

        assert_eq!(info.collections[0].indexes, 1);
        assert_eq!(info.collections[0].index_specs[0], doc! { "key": { "email": 1 }, "name": "email_1", "unique": true });
        assert_eq!(info.collections[0].options, doc! { "validator": { "total": { "$type": "number" } } });
        assert_eq!(info.views.iter().map(|view| view.name.as_str()).collect::<Vec<_>>(), ["recent"]);
        assert_eq!(info.views[0].view_on, "orders");
    }

    #[test]
    fn a_broken_manifest_is_reported() {
        assert!(describe(&mut archive(&[(MANIFEST, "{ nope")])).unwrap_err().contains("not valid"));
    }

    #[test]
    fn documents_are_read_from_json_lines() {
        let text = "{\"_id\":{\"$oid\":\"507f1f77bcf86cd799439011\"},\"n\":{\"$numberLong\":\"1\"}}\n\n{\"n\":2}\n";

        assert_eq!(
            read_all(text).unwrap(),
            vec![
                doc! { "_id": mongodb::bson::oid::ObjectId::parse_str("507f1f77bcf86cd799439011").unwrap(), "n": 1_i64 },
                doc! { "n": 2_i32 },
            ]
        );
    }

    #[test]
    fn documents_are_read_from_a_json_array() {
        let text = r#"
        [
          { "name": "a ] tricky } \"string\" [ {", "tags": ["x", "y"], "nested": { "list": [ { "k": 1 } ] } },
          {"n": 2}
        ]
        "#;

        assert_eq!(
            read_all(text).unwrap(),
            vec![
                doc! { "name": "a ] tricky } \"string\" [ {", "tags": ["x", "y"], "nested": { "list": [ { "k": 1 } ] } },
                doc! { "n": 2_i32 },
            ]
        );
    }

    #[test]
    fn empty_files_and_arrays_hold_no_documents() {
        assert!(read_all("").unwrap().is_empty());
        assert!(read_all("  \n ").unwrap().is_empty());
        assert!(read_all("[]").unwrap().is_empty());
        assert!(read_all("[\n]\n").unwrap().is_empty());
    }

    #[test]
    fn malformed_content_is_an_error() {
        assert!(read_all("{\"n\":1}\n{ nope }\n").is_err());
        assert!(read_all("[ {\"n\":1}, 5 ]").is_err());
        assert!(read_all("[ {\"n\":1}, {\"n\":").is_err());
        assert!(read_all("[1, 2]").is_err());
        assert!(read_all("\"just a string\"").is_err());
    }

    #[test]
    fn what_the_export_writes_can_be_read_back() {
        let original = vec![
            doc! { "_id": 1_i32, "price": mongodb::bson::Decimal128::from_bytes([0; 16]), "at": mongodb::bson::DateTime::from_millis(5) },
            doc! { "_id": 2_i32, "text": "line\nbreak and \"quotes\"", "big": 9_007_199_254_740_993_i64 },
        ];

        for pretty in [false, true] {
            let mut text = String::new();

            if pretty {
                text.push('[');
            }

            for (index, document) in original.iter().enumerate() {
                let json = Bson::Document(document.clone()).into_canonical_extjson();

                if pretty {
                    text.push_str(if index == 0 { "\n" } else { ",\n" });
                    text.push_str(&serde_json::to_string_pretty(&json).unwrap());
                } else {
                    text.push_str(&serde_json::to_string(&json).unwrap());
                    text.push('\n');
                }
            }

            if pretty {
                text.push_str("\n]\n");
            }

            assert_eq!(read_all(&text).unwrap(), original, "pretty = {pretty}");
        }
    }

    #[test]
    fn collection_names_are_checked() {
        assert!(validate_collection_name("orders").is_ok());
        assert!(validate_collection_name("audit.log").is_ok());

        for name in ["", "a$b", "system.users"] {
            assert!(validate_collection_name(name).is_err(), "{name:?} should be refused");
        }
    }
}
