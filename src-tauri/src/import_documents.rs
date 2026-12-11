use std::{
    fs::File,
    io::{BufRead, BufReader, Read},
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
};

use chrono::{DateTime, NaiveDate, NaiveDateTime};
use mongodb::{
    bson::{doc, oid::ObjectId, Bson, Document},
    Collection, Database,
};
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, State};

use crate::{cancellation, client_for, server_errors, values::validate_path, AppState};

const BATCH_SIZE: usize = 500;
// Records read to learn a file's fields.
const INSPECTED_RECORDS: usize = 500;
const PREVIEWED_RECORDS: usize = 5;
const DUPLICATE_KEY: i32 = 11000;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileFormat {
    // Extended JSON: an array of documents, or one document per line.
    Json,
    Csv,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FieldKind {
    // As it is in the file.
    Keep,
    // Numbers and true or false recognised in text, the rest left as text.
    Auto,
    String,
    Number,
    Boolean,
    Date,
    ObjectId,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldMapping {
    // The field or column in the file.
    source: String,
    // Where it goes in the document; a dotted name makes nested documents.
    target: String,
    include: bool,
    kind: FieldKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ImportMode {
    // Every record becomes a new document; one whose _id is taken is left out.
    Insert,
    // A document with the same key gets the record's fields; the others are added.
    Merge,
    // A document with the same key is replaced by the record; the others are added.
    Replace,
    // Only documents with the same key get the record's fields; nothing is added.
    Update,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentsImport {
    path: String,
    format: FileFormat,
    // For CSV: the character between values.
    #[serde(default = "comma")]
    delimiter: char,
    // Fields of the file not listed keep their name and value.
    #[serde(default)]
    mapping: Vec<FieldMapping>,
    mode: ImportMode,
    // Fields, as named in the documents, matching a record with a document; _id when empty.
    #[serde(default)]
    key: Vec<String>,
}

fn comma() -> char {
    ','
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileField {
    name: String,
    // A few values of it, in canonical Extended JSON.
    samples: Vec<serde_json::Value>,
    // For JSON: the types it has, as BSON names them.
    types: Vec<String>,
    // Records among those read that have it.
    count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    format: FileFormat,
    delimiter: char,
    fields: Vec<FileField>,
    // Records read to learn the fields; fewer than the file holds when it is large.
    records: usize,
    size: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRow {
    // The document the record becomes, or why it can't.
    document: Option<serde_json::Value>,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentsImportProgress {
    records: u64,
    bytes: u64,
    size: u64,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentsImportSummary {
    records: u64,
    inserted: u64,
    // Documents that changed, and those matched that already held the same values.
    updated: u64,
    unchanged: u64,
    // Records left out: in Insert mode, their _id or a unique value was taken; in Update mode, nothing matched.
    skipped: u64,
    failed: u64,
    // Why the first refused record was refused, with its number in the file.
    first_failure: Option<String>,
    cancelled: bool,
}

impl DocumentsImportSummary {
    fn fail(&mut self, count: u64, reason: impl FnOnce() -> String) {
        if self.first_failure.is_none() && count > 0 {
            self.first_failure = Some(reason());
        }
        self.failed += count;
    }
}

// ---------------------------------------------------------------------------------------------
// Reading

// Values separated by `delimiter`, with quotes around values holding it, quotes or line breaks.
pub struct CsvRows<R: BufRead> {
    input: R,
    delimiter: u8,
    started: bool,
}

impl<R: BufRead> CsvRows<R> {
    pub fn new(input: R, delimiter: u8) -> Self {
        Self { input, delimiter, started: false }
    }

    fn byte(&mut self) -> Result<Option<u8>, String> {
        let buffer = self.input.fill_buf().map_err(|error| format!("Failed to read the file: {error}"))?;
        let Some(&byte) = buffer.first() else { return Ok(None) };
        self.input.consume(1);
        Ok(Some(byte))
    }

    fn row(&mut self) -> Result<Option<Vec<String>>, String> {
        if !self.started {
            self.started = true;
            // A byte order mark that some programs write before the header.
            if self.input.fill_buf().map_err(|error| error.to_string())?.starts_with(&[0xEF, 0xBB, 0xBF]) {
                self.input.consume(3);
            }
        }

        let mut fields = Vec::new();
        let mut field = Vec::new();
        let mut quoted = false;
        let mut any = false;
        let take = |field: &mut Vec<u8>| String::from_utf8_lossy(&std::mem::take(field)).into_owned();

        loop {
            let Some(byte) = self.byte()? else {
                if quoted {
                    return Err("The file ends inside a quoted value".to_string());
                }
                if !any {
                    return Ok(None);
                }
                fields.push(take(&mut field));
                return Ok(Some(fields));
            };
            any = true;

            if quoted {
                if byte == b'"' {
                    if self.input.fill_buf().map_err(|error| error.to_string())?.first() == Some(&b'"') {
                        self.input.consume(1);
                        field.push(b'"');
                    } else {
                        quoted = false;
                    }
                } else {
                    field.push(byte);
                }
            } else if byte == b'"' && field.is_empty() {
                quoted = true;
            } else if byte == self.delimiter {
                fields.push(take(&mut field));
            } else if byte == b'\n' {
                if field.last() == Some(&b'\r') {
                    field.pop();
                }
                fields.push(take(&mut field));
                return Ok(Some(fields));
            } else {
                field.push(byte);
            }
        }
    }
}

impl<R: BufRead> Iterator for CsvRows<R> {
    type Item = Result<Vec<String>, String>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            match self.row().transpose()? {
                // Blank lines carry nothing.
                Ok(row) if row.len() == 1 && row[0].is_empty() => continue,
                other => return Some(other),
            }
        }
    }
}

// The character most used between the names of the header.
pub fn guess_delimiter(header: &str) -> char {
    // On a tie the earlier candidate wins: max_by_key keeps the last of equals, so the list is reversed.
    [',', ';', '\t', '|'].into_iter().rev().max_by_key(|candidate| header.matches(*candidate).count()).unwrap_or(',')
}

// Column names, made unique and never empty.
fn header_names(row: Vec<String>) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();

    for (index, name) in row.into_iter().enumerate() {
        let base = if name.trim().is_empty() { format!("column {}", index + 1) } else { name.trim().to_string() };
        let mut name = base.clone();
        let mut suffix = 2;
        while names.contains(&name) {
            name = format!("{base} {suffix}");
            suffix += 1;
        }
        names.push(name);
    }

    names
}

type Records = Box<dyn Iterator<Item = Result<Document, String>> + Send>;

// Counts the bytes read, for the progress of a large file.
struct Counted<R> {
    inner: R,
    read: Arc<AtomicU64>,
}

impl<R: Read> Read for Counted<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let count = self.inner.read(buffer)?;
        self.read.fetch_add(count as u64, Ordering::Relaxed);
        Ok(count)
    }
}

// The records of a file, each as a document: for CSV, one text value per column, under the column's name.
fn records(path: &str, format: FileFormat, delimiter: char, read: Arc<AtomicU64>) -> Result<Records, String> {
    let file = File::open(path).map_err(|error| format!("Failed to open {path}: {error}"))?;
    let input = BufReader::new(Counted { inner: file, read });

    match format {
        FileFormat::Json => crate::import::documents(input),
        FileFormat::Csv => {
            let delimiter = u8::try_from(delimiter).map_err(|_| "Choose a plain character to separate the values".to_string())?;
            let mut rows = CsvRows::new(input, delimiter);
            let header = match rows.next() {
                Some(row) => header_names(row?),
                None => return Ok(Box::new(std::iter::empty())),
            };

            Ok(Box::new(rows.map(move |row| {
                let row = row?;
                let mut document = Document::new();
                for (name, value) in header.iter().zip(row) {
                    document.insert(name.clone(), value);
                }
                Ok(document)
            })))
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Converting

fn number_from(text: &str) -> Option<Bson> {
    let text = text.trim();
    if let Ok(number) = text.parse::<i32>() {
        return Some(Bson::Int32(number));
    }
    if let Ok(number) = text.parse::<i64>() {
        return Some(Bson::Int64(number));
    }
    text.parse::<f64>().ok().filter(|number| number.is_finite()).map(Bson::Double)
}

fn boolean_from(text: &str) -> Option<bool> {
    match text.trim().to_lowercase().as_str() {
        "true" | "yes" | "1" => Some(true),
        "false" | "no" | "0" => Some(false),
        _ => None,
    }
}

fn date_from(text: &str) -> Option<Bson> {
    let text = text.trim();
    let millis = DateTime::parse_from_rfc3339(text)
        .map(|date| date.timestamp_millis())
        .or_else(|_| NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S").map(|date| date.and_utc().timestamp_millis()))
        .or_else(|_| NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S").map(|date| date.and_utc().timestamp_millis()))
        .or_else(|_| NaiveDate::parse_from_str(text, "%Y-%m-%d").map(|date| date.and_hms_opt(0, 0, 0).unwrap_or_default().and_utc().timestamp_millis()))
        .ok()?;
    Some(Bson::DateTime(mongodb::bson::DateTime::from_millis(millis)))
}

fn text_of(value: &Bson) -> String {
    match value {
        Bson::String(text) => text.clone(),
        other => other.clone().into_relaxed_extjson().to_string(),
    }
}

// The value as `kind` wants it; text that is empty stays out of the document.
pub fn convert(value: Bson, kind: FieldKind) -> Result<Option<Bson>, String> {
    if matches!(&value, Bson::String(text) if text.is_empty()) && kind != FieldKind::Keep && kind != FieldKind::String {
        return Ok(None);
    }

    let fail = |what: &str| Err(format!("{} is not {what}", text_of(&value)));

    Ok(Some(match kind {
        FieldKind::Keep => value,
        FieldKind::String => Bson::String(text_of(&value)),
        FieldKind::Auto => match &value {
            Bson::String(text) => number_from(text)
                .or_else(|| match text.trim() {
                    "true" => Some(Bson::Boolean(true)),
                    "false" => Some(Bson::Boolean(false)),
                    _ => None,
                })
                .unwrap_or(value),
            _ => value,
        },
        FieldKind::Number => match &value {
            Bson::Int32(_) | Bson::Int64(_) | Bson::Double(_) | Bson::Decimal128(_) => value,
            Bson::String(text) => match number_from(text) {
                Some(number) => number,
                None => return fail("a number"),
            },
            _ => return fail("a number"),
        },
        FieldKind::Boolean => match &value {
            Bson::Boolean(_) => value,
            Bson::String(text) => match boolean_from(text) {
                Some(flag) => Bson::Boolean(flag),
                None => return fail("true or false"),
            },
            _ => return fail("true or false"),
        },
        FieldKind::Date => match &value {
            Bson::DateTime(_) => value,
            Bson::Int32(_) | Bson::Int64(_) => {
                Bson::DateTime(mongodb::bson::DateTime::from_millis(crate::indexes::as_number(&value).unwrap_or(0.0) as i64))
            }
            Bson::String(text) => match date_from(text) {
                Some(date) => date,
                None => return fail("a date such as 2026-10-17 or 2026-10-17T14:30:00Z"),
            },
            _ => return fail("a date"),
        },
        FieldKind::ObjectId => match &value {
            Bson::ObjectId(_) => value,
            Bson::String(text) => match ObjectId::parse_str(text.trim()) {
                Ok(id) => Bson::ObjectId(id),
                Err(_) => return fail("an ObjectId of 24 hexadecimal characters"),
            },
            _ => return fail("an ObjectId"),
        },
    }))
}

// The document a record becomes: fields left out, renamed, nested and converted as mapped.
pub fn transform(record: Document, mapping: &[FieldMapping]) -> Result<Document, String> {
    let mut document = Document::new();

    for (name, value) in record {
        let mapped = mapping.iter().find(|field| field.source == name);
        if mapped.is_some_and(|field| !field.include) {
            continue;
        }

        let target = mapped.map(|field| field.target.trim()).filter(|target| !target.is_empty()).unwrap_or(&name).to_string();
        let kind = mapped.map(|field| field.kind).unwrap_or(FieldKind::Keep);
        let Some(value) = convert(value, kind).map_err(|error| format!("{name}: {error}"))? else { continue };

        document = if target.contains('.') {
            server_errors::with_value_at(document, &target, value).ok_or_else(|| format!("{target} can't hold both a value and fields"))?
        } else {
            document.insert(target, value);
            document
        };
    }

    Ok(document)
}

// ---------------------------------------------------------------------------------------------
// Writing

fn key_filter(document: &Document, key: &[String]) -> Result<Document, String> {
    let mut filter = Document::new();
    for field in key {
        match server_errors::value_at(document, field) {
            Some(Bson::Null) | None => return Err(format!("it has no {field}")),
            Some(value) => filter.insert(field.clone(), value),
        };
    }
    Ok(filter)
}

struct Writer<'a> {
    database: &'a Database,
    collection: Collection<Document>,
    mode: ImportMode,
    key: &'a [String],
}

impl Writer<'_> {
    async fn insert(&self, batch: Vec<(u64, Document)>, summary: &mut DocumentsImportSummary) -> Result<(), String> {
        let numbers: Vec<u64> = batch.iter().map(|(number, _)| *number).collect();
        let count = batch.len() as u64;

        match self.collection.insert_many(batch.into_iter().map(|(_, document)| document)).ordered(false).await {
            Ok(_) => summary.inserted += count,
            Err(error) => match error.kind.as_ref() {
                mongodb::error::ErrorKind::InsertMany(failure) if failure.write_concern_error.is_none() => {
                    let errors = failure.write_errors.as_deref().unwrap_or_default();
                    let duplicates = errors.iter().filter(|error| error.code == DUPLICATE_KEY).count() as u64;
                    let other = errors.iter().find(|error| error.code != DUPLICATE_KEY);
                    summary.inserted += count - errors.len() as u64;
                    summary.skipped += duplicates;
                    summary.fail(errors.len() as u64 - duplicates, || {
                        let error = other.expect("a refusal that is not a duplicate");
                        format!("Record {}: {}", numbers.get(error.index).copied().unwrap_or(0), error.message)
                    });
                }
                _ => return Err(server_errors::describe("import the documents", &error)),
            },
        }

        Ok(())
    }

    async fn update(&self, batch: Vec<(u64, Document)>, summary: &mut DocumentsImportSummary) -> Result<(), String> {
        let by_id = self.key == ["_id"];
        let mut numbers = Vec::new();
        let mut updates = Vec::new();

        for (number, mut document) in batch {
            let filter = match key_filter(&document, self.key) {
                Ok(filter) => filter,
                Err(reason) => {
                    summary.fail(1, || format!("Record {number}: {reason}"));
                    continue;
                }
            };

            // The key's own fields come from the filter when a document is added.
            if !by_id || self.mode != ImportMode::Replace {
                document.remove("_id");
            }

            let update = match self.mode {
                ImportMode::Replace => document,
                _ if document.is_empty() => {
                    summary.unchanged += 1;
                    continue;
                }
                _ => doc! { "$set": document },
            };

            numbers.push(number);
            updates.push(doc! { "q": filter, "u": update, "upsert": self.mode != ImportMode::Update });
        }

        if updates.is_empty() {
            return Ok(());
        }

        let count = updates.len() as u64;
        let reply = self
            .database
            .run_command(doc! { "update": self.collection.name(), "updates": updates, "ordered": false })
            .await
            .map_err(|error| server_errors::describe("import the documents", &error))?;

        let number = |key: &str| reply.get(key).and_then(crate::indexes::as_number).unwrap_or(0.0) as u64;
        let upserted = reply.get_array("upserted").map(|ids| ids.len() as u64).unwrap_or(0);
        let errors: Vec<Document> = reply.get_array("writeErrors").map(|errors| errors.iter().filter_map(Bson::as_document).cloned().collect()).unwrap_or_default();
        let matched = number("n") - upserted;
        let modified = number("nModified");

        summary.inserted += upserted;
        summary.updated += modified;
        summary.unchanged += matched - modified;
        if self.mode == ImportMode::Update {
            summary.skipped += count - matched - errors.len() as u64;
        }
        summary.fail(errors.len() as u64, || {
            let error = &errors[0];
            let index = error.get("index").and_then(crate::indexes::as_number).unwrap_or(0.0) as usize;
            format!("Record {}: {}", numbers.get(index).copied().unwrap_or(0), error.get_str("errmsg").unwrap_or("refused"))
        });

        Ok(())
    }

    async fn write(&self, batch: Vec<(u64, Document)>, summary: &mut DocumentsImportSummary) -> Result<(), String> {
        match self.mode {
            ImportMode::Insert => self.insert(batch, summary).await,
            _ => self.update(batch, summary).await,
        }
    }
}

fn checked(request: &DocumentsImport) -> Result<Vec<String>, String> {
    for field in &request.mapping {
        if field.include && !field.target.trim().is_empty() {
            validate_path(field.target.trim()).map_err(|_| format!("\"{}\" can't be a field name", field.target.trim()))?;
        }
    }

    let key: Vec<String> = request.key.iter().map(|field| field.trim().to_string()).filter(|field| !field.is_empty()).collect();
    let key = if key.is_empty() { vec!["_id".to_string()] } else { key };
    key.iter().try_for_each(|field| validate_path(field).map_err(|_| format!("\"{field}\" can't match documents")))?;

    Ok(key)
}

// ---------------------------------------------------------------------------------------------
// Commands

// Reads the beginning of a file to learn its fields. The format and the CSV delimiter are guessed
// from the file unless given.
#[tauri::command]
pub fn inspect_documents_file(path: String, format: Option<FileFormat>, delimiter: Option<char>) -> Result<FileInfo, String> {
    let size = std::fs::metadata(&path).map_err(|error| format!("Failed to open {path}: {error}"))?.len();
    let extension = Path::new(&path).extension().and_then(|extension| extension.to_str()).unwrap_or("").to_lowercase();
    let format = format.unwrap_or(if ["csv", "tsv", "txt"].contains(&extension.as_str()) { FileFormat::Csv } else { FileFormat::Json });

    let delimiter = match (format, delimiter) {
        (FileFormat::Json, _) => ',',
        (FileFormat::Csv, Some(delimiter)) => delimiter,
        _ if extension == "tsv" => '\t',
        (FileFormat::Csv, None) => {
            let mut first = String::new();
            BufReader::new(File::open(&path).map_err(|error| error.to_string())?).read_line(&mut first).map_err(|error| error.to_string())?;
            guess_delimiter(&first)
        }
    };

    let mut fields: Vec<FileField> = Vec::new();
    let mut count = 0;

    for record in records(&path, format, delimiter, Arc::default())?.take(INSPECTED_RECORDS) {
        let record = record?;
        count += 1;

        for (name, value) in record {
            let index = match fields.iter().position(|field| field.name == name) {
                Some(index) => index,
                None => {
                    fields.push(FileField { name: name.clone(), samples: Vec::new(), types: Vec::new(), count: 0 });
                    fields.len() - 1
                }
            };
            let field = &mut fields[index];
            field.count += 1;

            let type_name = format!("{:?}", value.element_type());
            if !field.types.contains(&type_name) {
                field.types.push(type_name);
            }
            let sample = value.into_canonical_extjson();
            if field.samples.len() < 3 && sample != serde_json::json!("") && !field.samples.contains(&sample) {
                field.samples.push(sample);
            }
        }
    }

    Ok(FileInfo { format, delimiter, fields, records: count, size })
}

// The first records as the import would write them.
#[tauri::command]
pub fn preview_documents_import(request: DocumentsImport) -> Result<Vec<PreviewRow>, String> {
    checked(&request)?;

    Ok(records(&request.path, request.format, request.delimiter, Arc::default())?
        .take(PREVIEWED_RECORDS)
        .map(|record| match record.and_then(|record| transform(record, &request.mapping)) {
            Ok(document) => PreviewRow { document: Some(Bson::Document(document).into_canonical_extjson()), error: None },
            Err(error) => PreviewRow { document: None, error: Some(error) },
        })
        .collect())
}

pub async fn import(
    database: &Database,
    collection: &str,
    request: &DocumentsImport,
    cancel: &AtomicBool,
    progress: impl Fn(DocumentsImportProgress),
) -> Result<DocumentsImportSummary, String> {
    let key = checked(request)?;
    let size = std::fs::metadata(&request.path).map(|metadata| metadata.len()).unwrap_or(0);
    let read = Arc::new(AtomicU64::new(0));
    let source = records(&request.path, request.format, request.delimiter, read.clone())?;
    let writer = Writer { database, collection: database.collection(collection), mode: request.mode, key: &key };
    let mut summary = DocumentsImportSummary::default();
    let mut batch = Vec::with_capacity(BATCH_SIZE);

    for record in source {
        summary.records += 1;
        let number = summary.records;

        match record.and_then(|record| transform(record, &request.mapping)) {
            Ok(document) => batch.push((number, document)),
            // A file that can't be read further ends the import; a record that can't be converted is counted.
            Err(error) if error.starts_with("Failed to read") || error.contains("ends") => return Err(error),
            Err(error) => summary.fail(1, || format!("Record {number}: {error}")),
        }

        if batch.len() == BATCH_SIZE {
            if cancel.load(Ordering::Relaxed) {
                summary.cancelled = true;
                return Ok(summary);
            }
            writer.write(std::mem::take(&mut batch), &mut summary).await?;
            progress(DocumentsImportProgress { records: summary.records, bytes: read.load(Ordering::Relaxed), size });
        }
    }

    if !batch.is_empty() {
        writer.write(batch, &mut summary).await?;
    }
    progress(DocumentsImportProgress { records: summary.records, bytes: size, size });

    Ok(summary)
}

#[tauri::command]
pub async fn import_documents(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    request: DocumentsImport,
    // Chosen by the caller, so that it can ask for this import to be cancelled.
    operation_id: String,
    on_progress: Channel<DocumentsImportProgress>,
) -> Result<DocumentsImportSummary, String> {
    crate::environments::ensure_writable(&state, &connection_id)?;

    let database = client_for(&state, &connection_id)?.database(&database_name);
    let cancel = cancellation::register(&state, &operation_id)?;
    let result = import(&database, &collection_name, &request, &cancel, |progress| {
        // The frontend may be gone; the import itself doesn't depend on it.
        let _ = on_progress.send(progress);
    })
    .await;
    cancellation::unregister(&state, &operation_id);

    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn rows(text: &str, delimiter: u8) -> Vec<Vec<String>> {
        CsvRows::new(Cursor::new(text.as_bytes().to_vec()), delimiter).collect::<Result<_, _>>().unwrap()
    }

    fn mapping(source: &str, target: &str, kind: FieldKind) -> FieldMapping {
        FieldMapping { source: source.into(), target: target.into(), include: true, kind }
    }

    #[test]
    fn csv_values_are_split_with_quotes_and_line_breaks() {
        let text = "\u{feff}name,note,age\r\nAda,\"likes \"\"tea\"\", and cake\",36\n\nBob,\"two\nlines\",\n";

        assert_eq!(
            rows(text, b','),
            [
                vec!["name", "note", "age"],
                vec!["Ada", "likes \"tea\", and cake", "36"],
                vec!["Bob", "two\nlines", ""],
            ]
        );
        assert_eq!(rows("a;b\n1;2", b';'), [vec!["a", "b"], vec!["1", "2"]]);
        assert!(CsvRows::new(Cursor::new(b"a,\"open".to_vec()), b',').collect::<Result<Vec<_>, _>>().is_err());
    }

    #[test]
    fn headers_and_delimiters_are_worked_out() {
        assert_eq!(guess_delimiter("a;b;c,d"), ';');
        assert_eq!(guess_delimiter("a\tb"), '\t');
        assert_eq!(guess_delimiter("single"), ',');
        assert_eq!(header_names(vec!["a".into(), "".into(), "a".into()]), ["a", "column 2", "a 2"]);
    }

    #[test]
    fn values_are_converted_as_asked() {
        let text = |value: &str| Bson::String(value.into());

        assert_eq!(convert(text("42"), FieldKind::Auto).unwrap(), Some(Bson::Int32(42)));
        assert_eq!(convert(text("5000000000"), FieldKind::Auto).unwrap(), Some(Bson::Int64(5_000_000_000)));
        assert_eq!(convert(text("2.5"), FieldKind::Number).unwrap(), Some(Bson::Double(2.5)));
        assert_eq!(convert(text("007"), FieldKind::String).unwrap(), Some(text("007")));
        assert_eq!(convert(text("true"), FieldKind::Auto).unwrap(), Some(Bson::Boolean(true)));
        assert_eq!(convert(text("no"), FieldKind::Boolean).unwrap(), Some(Bson::Boolean(false)));
        assert_eq!(convert(text(""), FieldKind::Auto).unwrap(), None);
        assert_eq!(convert(text(""), FieldKind::String).unwrap(), Some(text("")));
        assert_eq!(
            convert(text("2026-10-17"), FieldKind::Date).unwrap(),
            Some(Bson::DateTime(mongodb::bson::DateTime::parse_rfc3339_str("2026-10-17T00:00:00Z").unwrap()))
        );
        assert_eq!(
            convert(text("2026-10-17T14:30:00+02:00"), FieldKind::Date).unwrap(),
            Some(Bson::DateTime(mongodb::bson::DateTime::parse_rfc3339_str("2026-10-17T12:30:00Z").unwrap()))
        );
        assert!(matches!(convert(text("65a000000000000000000001"), FieldKind::ObjectId).unwrap(), Some(Bson::ObjectId(_))));
        assert_eq!(convert(Bson::Int32(7), FieldKind::String).unwrap(), Some(text("7")));
        assert!(convert(text("abc"), FieldKind::Number).unwrap_err().contains("abc is not a number"));
        assert!(convert(text("soon"), FieldKind::Date).is_err());
    }

    #[test]
    fn records_are_mapped_into_documents() {
        let record = doc! { "id": "7", "first": "Ada", "city": "London", "secret": "x", "extra": "kept" };
        let mapped = transform(
            record,
            &[
                mapping("id", "_id", FieldKind::Number),
                mapping("first", "name.first", FieldKind::String),
                mapping("city", "name.city", FieldKind::Keep),
                FieldMapping { source: "secret".into(), target: "secret".into(), include: false, kind: FieldKind::Keep },
            ],
        )
        .unwrap();

        assert_eq!(mapped, doc! { "_id": 7, "name": { "first": "Ada", "city": "London" }, "extra": "kept" });
        assert!(transform(doc! { "a": "1", "b": "2" }, &[mapping("a", "x", FieldKind::Keep), mapping("b", "x.y", FieldKind::Keep)]).is_err());
        assert!(transform(doc! { "n": "many" }, &[mapping("n", "n", FieldKind::Number)]).unwrap_err().starts_with("n: many"));
    }

    #[test]
    fn requests_read_their_defaults() {
        let request: DocumentsImport = serde_json::from_value(serde_json::json!({ "path": "/a.csv", "format": "csv", "mode": "merge" })).unwrap();

        assert_eq!((request.delimiter, request.mode), (',', ImportMode::Merge));
        assert_eq!(checked(&request).unwrap(), ["_id"]);
        let bad: DocumentsImport = serde_json::from_value(serde_json::json!({ "path": "/a.csv", "format": "csv", "mode": "merge", "key": ["$x"] })).unwrap();
        assert!(checked(&bad).is_err());
    }
}
