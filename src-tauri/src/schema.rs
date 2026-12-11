use std::collections::{BTreeMap, HashSet};

use mongodb::bson::{doc, spec::ElementType, Bson, Document};
use serde::Serialize;
use tauri::State;

use crate::{client_for, documents::parse_document, indexes::as_number, server_errors, AppState};

const DEFAULT_SAMPLE: i64 = 1000;
const MAX_SAMPLE: i64 = 10_000;
const EXAMPLES: usize = 3;
// Past this depth, sub-documents are counted but not looked into.
const MAX_DEPTH: usize = 8;
// A collection whose documents have more fields than this is shown in part.
const MAX_FIELDS: usize = 2000;

// Type names as $type gives them, so that the frontend names them like everywhere else.
pub fn type_name(value: &Bson) -> &'static str {
    match value.element_type() {
        ElementType::Double => "double",
        ElementType::String => "string",
        ElementType::EmbeddedDocument => "object",
        ElementType::Array => "array",
        ElementType::Binary => "binData",
        ElementType::Undefined => "undefined",
        ElementType::ObjectId => "objectId",
        ElementType::Boolean => "bool",
        ElementType::DateTime => "date",
        ElementType::Null => "null",
        ElementType::RegularExpression => "regex",
        ElementType::DbPointer => "dbPointer",
        ElementType::JavaScriptCode => "javascript",
        ElementType::Symbol => "symbol",
        ElementType::JavaScriptCodeWithScope => "javascriptWithScope",
        ElementType::Int32 => "int",
        ElementType::Timestamp => "timestamp",
        ElementType::Int64 => "long",
        ElementType::Decimal128 => "decimal",
        ElementType::MaxKey => "maxKey",
        ElementType::MinKey => "minKey",
    }
}

#[derive(Debug, Default)]
struct FieldStats {
    // Documents that have the field.
    documents: u64,
    // Values seen, by type; inside arrays, each element counts.
    types: BTreeMap<&'static str, u64>,
    // For arrays: the types of their elements, and how long they are.
    element_types: BTreeMap<&'static str, u64>,
    shortest: Option<u64>,
    longest: Option<u64>,
    elements: u64,
    arrays: u64,
    // Smallest and largest number or date.
    min: Option<Bson>,
    max: Option<Bson>,
    examples: Vec<Bson>,
}

fn sort_key(value: &Bson) -> Option<f64> {
    match value {
        Bson::DateTime(date) => Some(date.timestamp_millis() as f64),
        Bson::Decimal128(decimal) => decimal.to_string().parse().ok(),
        other => as_number(other),
    }
}

impl FieldStats {
    fn value(&mut self, value: &Bson) {
        *self.types.entry(type_name(value)).or_default() += 1;
        self.observe(value);
    }

    // Widens the range and keeps an example, without counting a type: also for the elements of an array.
    fn observe(&mut self, value: &Bson) {
        if let Some(key) = sort_key(value) {
            if self.min.as_ref().and_then(sort_key).is_none_or(|min| key < min) {
                self.min = Some(value.clone());
            }
            if self.max.as_ref().and_then(sort_key).is_none_or(|max| key > max) {
                self.max = Some(value.clone());
            }
        }

        let shown = !matches!(value, Bson::Document(_) | Bson::Array(_) | Bson::Null | Bson::Binary(_));
        if shown && self.examples.len() < EXAMPLES && !self.examples.contains(value) {
            let mut example = value.clone();
            if let Bson::String(text) = &mut example {
                if text.chars().count() > 80 {
                    *text = text.chars().take(80).collect::<String>() + "…";
                }
            }
            self.examples.push(example);
        }
    }

    fn array(&mut self, items: &[Bson]) {
        let length = items.len() as u64;
        self.arrays += 1;
        self.elements += length;
        self.shortest = Some(self.shortest.map_or(length, |shortest| shortest.min(length)));
        self.longest = Some(self.longest.map_or(length, |longest| longest.max(length)));
        for item in items {
            *self.element_types.entry(type_name(item)).or_default() += 1;
        }
    }
}

#[derive(Default)]
pub struct Analysis {
    fields: BTreeMap<String, FieldStats>,
    // First-seen order, so that fields come out as documents write them.
    order: Vec<String>,
    documents: u64,
    truncated: bool,
}

impl Analysis {
    fn stats(&mut self, path: &str) -> Option<&mut FieldStats> {
        if !self.fields.contains_key(path) {
            if self.fields.len() >= MAX_FIELDS {
                self.truncated = true;
                return None;
            }
            self.order.push(path.to_string());
        }
        Some(self.fields.entry(path.to_string()).or_default())
    }

    fn visit(&mut self, path: &str, value: &Bson, depth: usize, seen: &mut HashSet<String>) {
        let Some(stats) = self.stats(path) else { return };
        if seen.insert(path.to_string()) {
            stats.documents += 1;
        }

        match value {
            Bson::Array(items) => {
                stats.array(items);
                stats.value(value);
                // The fields of documents inside an array are reached with the same dotted path.
                for item in items {
                    if let Bson::Document(inner) = item {
                        if depth < MAX_DEPTH {
                            self.fields_of(path, inner, depth + 1, seen);
                        }
                    } else if let Some(stats) = self.stats(path) {
                        stats.observe(item);
                    }
                }
            }
            Bson::Document(inner) => {
                stats.value(value);
                if depth < MAX_DEPTH {
                    self.fields_of(path, inner, depth + 1, seen);
                }
            }
            other => stats.value(other),
        }
    }

    fn fields_of(&mut self, prefix: &str, document: &Document, depth: usize, seen: &mut HashSet<String>) {
        for (key, value) in document {
            let path = if prefix.is_empty() { key.clone() } else { format!("{prefix}.{key}") };
            self.visit(&path, value, depth, seen);
        }
    }

    pub fn add(&mut self, document: &Document) {
        self.documents += 1;
        let mut seen = HashSet::new();
        self.fields_of("", document, 0, &mut seen);
    }
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FieldSchema {
    path: String,
    // How deep it is: 0 for a top-level field.
    depth: usize,
    documents: u64,
    // Most frequent first.
    types: Vec<(String, u64)>,
    element_types: Vec<(String, u64)>,
    // For arrays: fewest and most elements, and how many on average.
    shortest: Option<u64>,
    longest: Option<u64>,
    average_length: Option<f64>,
    min: Option<serde_json::Value>,
    max: Option<serde_json::Value>,
    examples: Vec<serde_json::Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionSchema {
    // Documents looked at.
    documents: u64,
    // True when they are a random sample rather than every document.
    sampled: bool,
    fields: Vec<FieldSchema>,
    // True when there were more fields than are shown.
    truncated: bool,
}

fn ranked(counts: &BTreeMap<&'static str, u64>) -> Vec<(String, u64)> {
    let mut list: Vec<(String, u64)> = counts.iter().filter(|(_, count)| **count > 0).map(|(name, count)| (name.to_string(), *count)).collect();
    list.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    list
}

impl Analysis {
    pub fn finish(self, sampled: bool) -> CollectionSchema {
        let Analysis { mut fields, order, documents, truncated } = self;

        let fields = order
            .into_iter()
            .filter_map(|path| {
                let stats = fields.remove(&path)?;
                Some(FieldSchema {
                    depth: path.matches('.').count(),
                    documents: stats.documents,
                    types: ranked(&stats.types),
                    element_types: ranked(&stats.element_types),
                    shortest: stats.shortest,
                    longest: stats.longest,
                    average_length: (stats.arrays > 0).then(|| stats.elements as f64 / stats.arrays as f64),
                    min: stats.min.map(Bson::into_canonical_extjson),
                    max: stats.max.map(Bson::into_canonical_extjson),
                    examples: stats.examples.into_iter().map(Bson::into_canonical_extjson).collect(),
                    path,
                })
            })
            .collect();

        CollectionSchema { documents, sampled, fields, truncated }
    }
}

// What the documents of a collection hold: every field, how often it appears and with which types,
// from a random sample of `sample` documents, or from every document when there are fewer.
#[tauri::command]
pub async fn analyze_schema(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    sample: Option<i64>,
) -> Result<CollectionSchema, String> {
    let filter = parse_document("filter", filter.as_deref())?.unwrap_or_default();
    let sample = sample.unwrap_or(DEFAULT_SAMPLE).clamp(1, MAX_SAMPLE);
    let collection = client_for(&state, &connection_id)?.database(&database_name).collection::<Document>(&collection_name);

    let mut pipeline = Vec::new();
    if !filter.is_empty() {
        pipeline.push(doc! { "$match": filter.clone() });
    }
    pipeline.push(doc! { "$sample": { "size": sample } });

    let matching = collection.count_documents(filter).await.map_err(|error| server_errors::describe("count the documents", &error))?;
    let mut cursor = collection.aggregate(pipeline).allow_disk_use(true).await.map_err(|error| server_errors::describe("read a sample", &error))?;

    let mut analysis = Analysis::default();
    while cursor.advance().await.map_err(|error| server_errors::describe("read a sample", &error))? {
        let document: Document = cursor.deserialize_current().map_err(|error| error.to_string())?;
        analysis.add(&document);
    }

    Ok(analysis.finish(matching > sample as u64))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::DateTime;

    fn analyze(documents: &[Document]) -> CollectionSchema {
        let mut analysis = Analysis::default();
        documents.iter().for_each(|document| analysis.add(document));
        analysis.finish(false)
    }

    fn field<'a>(schema: &'a CollectionSchema, path: &str) -> &'a FieldSchema {
        schema.fields.iter().find(|field| field.path == path).unwrap_or_else(|| panic!("no field {path}"))
    }

    #[test]
    fn fields_are_counted_with_their_types_and_ranges() {
        let schema = analyze(&[
            doc! { "_id": 1, "name": "Ada", "age": 36, "joined": DateTime::from_millis(1000) },
            doc! { "_id": 2, "name": "Bob", "age": 41_i64, "joined": DateTime::from_millis(500) },
            doc! { "_id": 3, "name": Bson::Null, "age": "unknown" },
        ]);

        assert_eq!(schema.documents, 3);
        assert_eq!(schema.fields.iter().map(|field| field.path.as_str()).collect::<Vec<_>>(), ["_id", "name", "age", "joined"]);

        let age = field(&schema, "age");
        assert_eq!(age.documents, 3);
        assert_eq!(age.types, [("int".to_string(), 1), ("long".to_string(), 1), ("string".to_string(), 1)]);
        assert_eq!(age.min, Some(serde_json::json!({ "$numberInt": "36" })));
        assert_eq!(age.max, Some(serde_json::json!({ "$numberLong": "41" })));

        let joined = field(&schema, "joined");
        assert_eq!(joined.documents, 2);
        assert_eq!(joined.min, Some(serde_json::json!({ "$date": { "$numberLong": "500" } })));

        assert_eq!(field(&schema, "name").types, [("string".to_string(), 2), ("null".to_string(), 1)]);
        assert_eq!(field(&schema, "name").examples, [serde_json::json!("Ada"), serde_json::json!("Bob")]);
    }

    #[test]
    fn nested_documents_and_arrays_are_looked_into() {
        let schema = analyze(&[
            doc! { "address": { "city": "Rome", "zip": "00100" }, "tags": ["a", "b"], "items": [{ "sku": "X", "qty": 1 }, { "sku": "Y" }] },
            doc! { "address": { "city": "Milan" }, "tags": [], "items": [{ "sku": "Z", "qty": 2 }] },
            doc! { "tags": "single" },
        ]);

        let city = field(&schema, "address.city");
        assert_eq!((city.depth, city.documents), (1, 2));
        assert_eq!(field(&schema, "address.zip").documents, 1);

        let tags = field(&schema, "tags");
        assert_eq!(tags.types, [("array".to_string(), 2), ("string".to_string(), 1)]);
        assert_eq!(tags.element_types, [("string".to_string(), 2)]);
        assert_eq!((tags.shortest, tags.longest, tags.average_length), (Some(0), Some(2), Some(1.0)));

        // A field of documents in an array counts once per document that has it.
        let sku = field(&schema, "items.sku");
        assert_eq!((sku.documents, sku.depth), (2, 1));
        assert_eq!(sku.types, [("string".to_string(), 3)]);
        assert_eq!(field(&schema, "items.qty").documents, 2);
    }

    #[test]
    fn long_texts_are_cut_in_examples() {
        let schema = analyze(&[doc! { "note": "x".repeat(200) }]);
        let example = field(&schema, "note").examples[0].as_str().unwrap().to_string();

        assert_eq!(example.chars().count(), 81);
        assert!(example.ends_with('…'));
    }
}
