use std::{
    fs::File,
    io::{Read, Write},
    path::Path,
};

use futures_util::io::{AsyncReadExt, AsyncWriteExt};
use mongodb::{
    bson::{doc, Bson, Document},
    options::GridFsBucketOptions,
    Database,
};
use serde::Serialize;
use tauri::State;

use crate::{client_for, documents::parse_document, indexes::as_number, server_errors, AppState};

// Files kept in GridFS buckets: a bucket is a pair of collections, <name>.files and <name>.chunks.

const BUFFER: usize = 256 * 1024;
const MAX_PAGE: i64 = 500;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredFile {
    // Canonical Extended JSON: usually an ObjectId.
    id: serde_json::Value,
    filename: Option<String>,
    length: f64,
    chunk_size: f64,
    // Milliseconds since the epoch.
    uploaded: Option<i64>,
    // Relaxed Extended JSON text, when the file has metadata.
    metadata: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePage {
    files: Vec<StoredFile>,
    total: u64,
}

// The buckets of a database: names whose .files and .chunks collections both exist.
pub fn buckets_of(collections: &[String]) -> Vec<String> {
    let mut buckets: Vec<String> = collections
        .iter()
        .filter_map(|name| name.strip_suffix(".files"))
        .filter(|bucket| collections.iter().any(|other| *other == format!("{bucket}.chunks")))
        .map(str::to_string)
        .collect();
    buckets.sort();
    buckets
}

pub fn stored_file(entry: &Document) -> Option<StoredFile> {
    Some(StoredFile {
        id: entry.get("_id")?.clone().into_canonical_extjson(),
        filename: entry.get_str("filename").ok().map(str::to_string),
        length: entry.get("length").and_then(as_number).unwrap_or(0.0),
        chunk_size: entry.get("chunkSize").and_then(as_number).unwrap_or(0.0),
        uploaded: entry.get_datetime("uploadDate").ok().map(|date| date.timestamp_millis()),
        metadata: entry
            .get_document("metadata")
            .ok()
            .filter(|metadata| !metadata.is_empty())
            .map(|metadata| Bson::Document(metadata.clone()).into_relaxed_extjson().to_string()),
    })
}

fn bucket(database: &Database, name: &str) -> mongodb::gridfs::GridFsBucket {
    database.gridfs_bucket(GridFsBucketOptions::builder().bucket_name(name.to_string()).build())
}

// A file's id, sent back as the Extended JSON it was listed with.
fn file_id(id: &str) -> Result<Bson, String> {
    let wrapped = parse_document("file id", Some(&format!(r#"{{"id":{id}}}"#)))?.unwrap_or_default();
    wrapped.get("id").cloned().ok_or_else(|| "The file's id is missing".to_string())
}

#[tauri::command]
pub async fn list_gridfs_buckets(state: State<'_, AppState>, connection_id: String, database_name: String) -> Result<Vec<String>, String> {
    let names = client_for(&state, &connection_id)?
        .database(&database_name)
        .list_collection_names()
        .await
        .map_err(|error| server_errors::describe("list the collections", &error))?;
    Ok(buckets_of(&names))
}

// The files of a bucket, newest first, whose name contains `search`.
#[tauri::command]
pub async fn list_gridfs_files(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    bucket_name: String,
    search: Option<String>,
    skip: Option<u64>,
    limit: Option<i64>,
) -> Result<FilePage, String> {
    let files = client_for(&state, &connection_id)?.database(&database_name).collection::<Document>(&format!("{bucket_name}.files"));
    let mut filter = doc! {};
    if let Some(search) = search.map(|search| search.trim().to_string()).filter(|search| !search.is_empty()) {
        filter.insert("filename", doc! { "$regex": regex_escape(&search), "$options": "i" });
    }

    let total = files.count_documents(filter.clone()).await.map_err(|error| server_errors::describe("count the files", &error))?;
    let mut cursor = files
        .find(filter)
        .sort(doc! { "uploadDate": -1, "_id": -1 })
        .skip(skip.unwrap_or(0))
        .limit(limit.unwrap_or(100).clamp(1, MAX_PAGE))
        .await
        .map_err(|error| server_errors::describe("list the files", &error))?;

    let mut listed = Vec::new();
    while cursor.advance().await.map_err(|error| server_errors::describe("list the files", &error))? {
        let entry: Document = cursor.deserialize_current().map_err(|error| error.to_string())?;
        listed.extend(stored_file(&entry));
    }
    Ok(FilePage { files: listed, total })
}

fn regex_escape(text: &str) -> String {
    text.chars().fold(String::new(), |mut escaped, character| {
        if r"\.+*?()|[]{}^$".contains(character) {
            escaped.push('\\');
        }
        escaped.push(character);
        escaped
    })
}

// Stores a file of the disk in a bucket, under its own name unless given another. Returns its id.
#[tauri::command]
pub async fn upload_gridfs_file(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    bucket_name: String,
    path: String,
    filename: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;
    let name = filename
        .filter(|name| !name.trim().is_empty())
        .or_else(|| Path::new(&path).file_name().map(|name| name.to_string_lossy().to_string()))
        .ok_or_else(|| "The file has no name".to_string())?;
    let mut source = File::open(&path).map_err(|error| format!("Failed to open {path}: {error}"))?;

    let bucket = bucket(&client_for(&state, &connection_id)?.database(&database_name), &bucket_name);
    let mut upload = bucket.open_upload_stream(&name).await.map_err(|error| server_errors::describe("store the file", &error))?;
    let id = upload.id().clone();

    let mut buffer = vec![0; BUFFER];
    loop {
        let read = match source.read(&mut buffer) {
            Ok(read) => read,
            Err(error) => {
                // What was stored so far is removed rather than left as a cut file.
                let _ = upload.abort().await;
                return Err(format!("Failed to read {path}: {error}"));
            }
        };
        if read == 0 {
            break;
        }
        if let Err(error) = upload.write_all(&buffer[..read]).await {
            let _ = upload.abort().await;
            return Err(format!("Failed to store the file: {error}"));
        }
    }
    upload.close().await.map_err(|error| format!("Failed to store the file: {error}"))?;

    Ok(id.into_canonical_extjson())
}

// Writes a stored file to the disk.
#[tauri::command]
pub async fn download_gridfs_file(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    bucket_name: String,
    id: String,
    path: String,
) -> Result<u64, String> {
    let bucket = bucket(&client_for(&state, &connection_id)?.database(&database_name), &bucket_name);
    let mut download =
        bucket.open_download_stream(file_id(&id)?).await.map_err(|error| server_errors::describe("read the file", &error))?;
    let mut target = File::create(&path).map_err(|error| format!("Failed to create {path}: {error}"))?;

    let mut buffer = vec![0; BUFFER];
    let mut written = 0;
    loop {
        let read = download.read(&mut buffer).await.map_err(|error| format!("Failed to read the file: {error}"))?;
        if read == 0 {
            break;
        }
        target.write_all(&buffer[..read]).map_err(|error| format!("Failed to write {path}: {error}"))?;
        written += read as u64;
    }
    Ok(written)
}

#[tauri::command]
pub async fn rename_gridfs_file(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    bucket_name: String,
    id: String,
    filename: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;
    if filename.trim().is_empty() {
        return Err("Enter a name for the file".to_string());
    }
    bucket(&client_for(&state, &connection_id)?.database(&database_name), &bucket_name)
        .rename(file_id(&id)?, filename.trim())
        .await
        .map_err(|error| server_errors::describe("rename the file", &error))
}

// Removes a file and its chunks.
#[tauri::command]
pub async fn delete_gridfs_file(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    bucket_name: String,
    id: String,
) -> Result<(), String> {
    crate::environments::ensure_writable(&state, &connection_id)?;
    bucket(&client_for(&state, &connection_id)?.database(&database_name), &bucket_name)
        .delete(file_id(&id)?)
        .await
        .map_err(|error| server_errors::describe("delete the file", &error))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::{oid::ObjectId, DateTime};

    #[test]
    fn buckets_need_both_collections() {
        let names = ["fs.files", "fs.chunks", "photos.files", "photos.chunks", "half.files", "orders"].map(String::from);
        assert_eq!(buckets_of(&names), ["fs", "photos"]);
    }

    #[test]
    fn files_are_read_from_their_documents() {
        let id = ObjectId::parse_str("65a000000000000000000001").unwrap();
        let file = stored_file(&doc! {
            "_id": id, "filename": "a.png", "length": 2048_i64, "chunkSize": 261120,
            "uploadDate": DateTime::from_millis(7), "metadata": { "owner": "ada" },
        })
        .unwrap();
        assert_eq!(file.id, serde_json::json!({ "$oid": "65a000000000000000000001" }));
        assert_eq!((file.length, file.uploaded, file.metadata.as_deref()), (2048.0, Some(7), Some(r#"{"owner":"ada"}"#)));
        assert_eq!(file_id(r#"{"$oid":"65a000000000000000000001"}"#).unwrap(), Bson::ObjectId(id));
        assert_eq!(regex_escape("a.b(1)"), r"a\.b\(1\)");
    }
}
