use std::{
    collections::HashSet,
    fs::{self, File},
    io::{BufReader, BufWriter, Seek, SeekFrom, Write},
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};

use mongodb::{
    bson::{spec::BinarySubtype, Bson, Document},
    options::FindOptions,
};
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, State};

use crate::{
    server_errors,
    cancellation, client_for,
    documents::parse_document,
    export::{partial_path, JsonSink},
    import::documents as read_documents,
    AppState,
};

// How often progress is reported while documents are being written.
const PROGRESS_INTERVAL: u64 = 500;

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DocumentFormat {
    // One canonical Extended JSON document per line.
    Jsonl,
    // An indented JSON array of canonical Extended JSON documents.
    Json,
    // A table with one column per field, nested fields included.
    Csv,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentExportSummary {
    documents: u64,
    // True when the export was stopped on request; no file is left behind in that case.
    cancelled: bool,
}

fn io_error(error: impl std::fmt::Display) -> String {
    format!("Failed to write the export: {error}")
}

fn uuid_text(bytes: &[u8]) -> String {
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

// A value as it reads best in a spreadsheet cell. Types with no plain form fall back to JSON.
fn cell_text(value: &Bson) -> String {
    match value {
        Bson::String(text) => text.clone(),
        Bson::Int32(number) => number.to_string(),
        Bson::Int64(number) => number.to_string(),
        Bson::Double(number) => number.to_string(),
        Bson::Decimal128(number) => number.to_string(),
        Bson::Boolean(flag) => flag.to_string(),
        Bson::Null | Bson::Undefined => String::new(),
        Bson::ObjectId(id) => id.to_hex(),
        Bson::DateTime(date) => date
            .try_to_rfc3339_string()
            .unwrap_or_else(|_| date.timestamp_millis().to_string()),
        Bson::Binary(binary) if binary.subtype == BinarySubtype::Uuid && binary.bytes.len() == 16 => {
            uuid_text(&binary.bytes)
        }
        other => other.clone().into_relaxed_extjson().to_string(),
    }
}

// Spreads a document over cells: nested documents become dotted columns, arrays stay in one cell.
fn flatten(document: &Document, prefix: &str, cells: &mut Vec<(String, String)>) {
    for (key, value) in document {
        let path = if prefix.is_empty() { key.clone() } else { format!("{prefix}.{key}") };

        match value {
            Bson::Document(nested) if !nested.is_empty() => flatten(nested, &path, cells),
            value => cells.push((path, cell_text(value))),
        }
    }
}

fn csv_field(text: &str) -> String {
    let needs_quotes = text.contains([',', '"', '\n', '\r']) || text.starts_with(' ') || text.ends_with(' ');

    if needs_quotes {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text.to_string()
    }
}

fn csv_line(fields: impl Iterator<Item = String>) -> String {
    let mut line = fields.map(|field| csv_field(&field)).collect::<Vec<_>>().join(",");
    line.push_str("\r\n");
    line
}

// Writes the table once every column is known. `cancel` is checked between rows; returns false when it stopped.
fn write_csv(
    columns: &[String],
    documents: impl Iterator<Item = Result<Document, String>>,
    mut out: impl Write,
    cancel: &AtomicBool,
) -> Result<bool, String> {
    // The byte order mark is what makes spreadsheet applications read the file as UTF-8.
    out.write_all("\u{feff}".as_bytes()).map_err(io_error)?;
    out.write_all(csv_line(columns.iter().cloned()).as_bytes()).map_err(io_error)?;

    for document in documents {
        if cancel.load(Ordering::Relaxed) {
            return Ok(false);
        }

        let mut cells = Vec::new();
        flatten(&document?, "", &mut cells);

        let row = columns.iter().map(|column| {
            cells
                .iter()
                .find(|(path, _)| path == column)
                .map(|(_, text)| text.clone())
                .unwrap_or_default()
        });

        out.write_all(csv_line(row).as_bytes()).map_err(io_error)?;
    }

    out.flush().map_err(io_error)?;
    Ok(true)
}

// Column names in the order they are first seen.
#[derive(Default)]
struct Columns {
    ordered: Vec<String>,
    seen: HashSet<String>,
}

impl Columns {
    fn add(&mut self, document: &Document) {
        let mut cells = Vec::new();
        flatten(document, "", &mut cells);

        for (path, _) in cells {
            if self.seen.insert(path.clone()) {
                self.ordered.push(path);
            }
        }
    }
}

// Writes the documents matching the query; returns how many, or None when cancelled.
async fn write_matching(
    state: &State<'_, AppState>,
    connection_id: &str,
    database_name: &str,
    collection_name: &str,
    filter: Option<Document>,
    sort: Option<Document>,
    format: DocumentFormat,
    file: File,
    cancel: &std::sync::Arc<AtomicBool>,
    on_progress: &Channel<u64>,
) -> Result<Option<u64>, String> {
    let mut options = FindOptions::default();
    options.sort = sort;

    let mut cursor = client_for(state, connection_id)?
        .database(database_name)
        .collection::<Document>(collection_name)
        .find(filter.unwrap_or_default()).with_options(options)
        .await
        .map_err(|error| server_errors::describe("query documents", &error))?;

    // A table needs all its columns before the first row can be written, and they are only known
    // once every document has been seen. So the documents first go to a temporary file.
    let csv = format == DocumentFormat::Csv;
    let staging = if csv { Some(tempfile::tempfile().map_err(io_error)?) } else { None };
    let destination = match &staging {
        Some(staging) => staging.try_clone().map_err(io_error)?,
        None => file.try_clone().map_err(io_error)?,
    };

    let mut sink = JsonSink::new(BufWriter::new(destination), format == DocumentFormat::Json).map_err(io_error)?;
    let mut columns = Columns::default();

    while cursor
        .advance()
        .await
        .map_err(|error| server_errors::describe("read documents", &error))?
    {
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }

        let document = cursor
            .deserialize_current()
            .map_err(|error| server_errors::describe("read a document", &error))?;

        if csv {
            columns.add(&document);
        }

        sink.write(document).map_err(io_error)?;

        if sink.count() % PROGRESS_INTERVAL == 0 {
            // The frontend may be gone; the export itself doesn't depend on it.
            let _ = on_progress.send(sink.count());
        }
    }

    let (writer, written) = sink.finish().map_err(io_error)?;
    writer.into_inner().map_err(io_error)?.sync_all().map_err(io_error)?;
    let _ = on_progress.send(written);

    let Some(mut staging) = staging else {
        return Ok(Some(written));
    };

    staging.seek(SeekFrom::Start(0)).map_err(io_error)?;
    let cancel = cancel.clone();

    // Only file work is left, so it runs off the async threads.
    let completed = tauri::async_runtime::spawn_blocking(move || {
        let documents = read_documents(BufReader::new(staging))?;
        let completed = write_csv(&columns.ordered, documents, BufWriter::new(&file), &cancel)?;

        file.sync_all().map_err(io_error)?;
        Ok::<bool, String>(completed)
    })
    .await
    .map_err(io_error)??;

    Ok(completed.then_some(written))
}

// Exports the documents of a collection that match a filter, in the given order, to a single file.
#[tauri::command]
pub async fn export_documents(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    sort: Option<String>,
    format: DocumentFormat,
    path: String,
    // Chosen by the caller, so that it can ask for this export to be cancelled.
    operation_id: String,
    // Receives the number of documents written so far.
    on_progress: Channel<u64>,
) -> Result<DocumentExportSummary, String> {
    let filter = parse_document("filter", filter.as_deref())?;
    let sort = parse_document("sort", sort.as_deref())?;

    let destination = PathBuf::from(&path);
    let partial = partial_path(&destination);
    let file = File::create(&partial).map_err(io_error)?;
    let cancel = cancellation::register(&state, &operation_id)?;

    let result = write_matching(
        &state,
        &connection_id,
        &database_name,
        &collection_name,
        filter,
        sort,
        format,
        file,
        &cancel,
        &on_progress,
    )
    .await;

    cancellation::unregister(&state, &operation_id);

    match result {
        Ok(Some(documents)) => {
            fs::rename(&partial, &destination).map_err(io_error)?;
            Ok(DocumentExportSummary { documents, cancelled: false })
        }
        other => {
            // Never leave a truncated file that could be mistaken for a complete one.
            let _ = fs::remove_file(&partial);
            other.map(|_| DocumentExportSummary { documents: 0, cancelled: true })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::{doc, oid::ObjectId, Binary, DateTime, Decimal128};
    use std::str::FromStr;

    fn flat(document: &Document) -> Vec<(String, String)> {
        let mut cells = Vec::new();
        flatten(document, "", &mut cells);
        cells
    }

    fn csv(columns: &[&str], documents: Vec<Document>) -> String {
        let columns: Vec<String> = columns.iter().map(|column| column.to_string()).collect();
        let mut out = Vec::new();

        assert!(write_csv(&columns, documents.into_iter().map(Ok), &mut out, &AtomicBool::new(false)).unwrap());
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn values_read_naturally_in_a_cell() {
        let id = ObjectId::parse_str("507f1f77bcf86cd799439011").unwrap();
        let uuid = Binary { subtype: BinarySubtype::Uuid, bytes: (0..16).collect() };

        let cells = flat(&doc! {
            "_id": id,
            "name": "Ada",
            "qty": 2_i32,
            "views": 9_007_199_254_740_993_i64,
            "ratio": 1.5,
            "whole": 5.0,
            "price": Decimal128::from_str("19.90").unwrap(),
            "paid": true,
            "note": Bson::Null,
            "at": DateTime::from_millis(0),
            "session": uuid,
        });

        let text: Vec<&str> = cells.iter().map(|(_, text)| text.as_str()).collect();

        assert_eq!(
            text,
            [
                "507f1f77bcf86cd799439011",
                "Ada",
                "2",
                "9007199254740993",
                "1.5",
                "5",
                "19.90",
                "true",
                "",
                "1970-01-01T00:00:00Z",
                "00010203-0405-0607-0809-0a0b0c0d0e0f",
            ]
        );
    }

    #[test]
    fn nested_documents_become_dotted_columns_and_arrays_stay_in_one_cell() {
        let cells = flat(&doc! {
            "customer": { "name": "Ada", "address": { "city": "Torino" } },
            "tags": ["new", "gift"],
            "items": [{ "sku": "A", "qty": 2_i32 }],
            "empty": {},
        });

        assert_eq!(
            cells,
            vec![
                ("customer.name".to_string(), "Ada".to_string()),
                ("customer.address.city".to_string(), "Torino".to_string()),
                ("tags".to_string(), r#"["new","gift"]"#.to_string()),
                ("items".to_string(), r#"[{"sku":"A","qty":2}]"#.to_string()),
                ("empty".to_string(), "{}".to_string()),
            ]
        );
    }

    #[test]
    fn fields_are_quoted_only_when_needed() {
        assert_eq!(csv_field("plain"), "plain");
        assert_eq!(csv_field(""), "");
        assert_eq!(csv_field("a,b"), "\"a,b\"");
        assert_eq!(csv_field("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(csv_field("two\nlines"), "\"two\nlines\"");
        assert_eq!(csv_field(" padded "), "\" padded \"");
    }

    #[test]
    fn columns_are_collected_in_the_order_first_seen() {
        let mut columns = Columns::default();

        columns.add(&doc! { "_id": 1_i32, "b": { "x": 1_i32 } });
        columns.add(&doc! { "_id": 2_i32, "a": 1_i32, "b": { "y": 2_i32, "x": 3_i32 } });

        assert_eq!(columns.ordered, ["_id", "b.x", "a", "b.y"]);
    }

    #[test]
    fn rows_follow_the_columns_and_leave_missing_fields_empty() {
        let text = csv(
            &["_id", "name", "address.city"],
            vec![
                doc! { "_id": 1_i32, "name": "Ada, Countess", "address": { "city": "London" } },
                doc! { "name": "Grace", "_id": 2_i32, "extra": true },
            ],
        );

        assert_eq!(text, "\u{feff}_id,name,address.city\r\n1,\"Ada, Countess\",London\r\n2,Grace,\r\n");
    }

    #[test]
    fn an_export_without_documents_is_only_a_header() {
        assert_eq!(csv(&[], vec![]), "\u{feff}\r\n");
    }

    #[test]
    fn writing_stops_when_cancelled() {
        let mut out = Vec::new();
        let cancelled = AtomicBool::new(true);

        let completed = write_csv(&["a".to_string()], vec![Ok(doc! { "a": 1_i32 })].into_iter(), &mut out, &cancelled);

        assert_eq!(completed, Ok(false));
    }

    #[test]
    fn a_staged_export_becomes_a_table() {
        // The two passes of a CSV export, without a server: documents go through the staging format and back.
        let documents = vec![
            doc! { "_id": 1_i32, "price": Decimal128::from_str("9.50").unwrap(), "at": DateTime::from_millis(1000) },
            doc! { "_id": 2_i32, "note": "multi\nline" },
        ];

        let mut columns = Columns::default();
        let mut sink = JsonSink::new(Vec::new(), false).unwrap();

        for document in &documents {
            columns.add(document);
            sink.write(document.clone()).unwrap();
        }

        let (staged, written) = sink.finish().unwrap();
        let mut out = Vec::new();
        let completed =
            write_csv(&columns.ordered, read_documents(std::io::Cursor::new(staged)).unwrap(), &mut out, &AtomicBool::new(false));

        assert_eq!(written, 2);
        assert_eq!(completed, Ok(true));
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "\u{feff}_id,price,at,note\r\n1,9.50,1970-01-01T00:00:01Z,\r\n2,,,\"multi\nline\"\r\n"
        );
    }
}
