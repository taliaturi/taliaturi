use std::collections::{BTreeMap, HashMap};

use mongodb::bson::{doc, Bson, Document};
use serde::Serialize;
use tauri::State;

use crate::{client_for, documents::parse_document, schema::type_name, server_errors, AppState};

// What the table shows in each column's header: from a random sample of the documents of the filter, how many have
// the field, of which types, and how its values spread: a histogram for numbers and dates, the most frequent values
// otherwise.

const DEFAULT_SAMPLE: i64 = 1000;
const MAX_SAMPLE: i64 = 5000;
const BANDS: usize = 12;
const TOP: usize = 5;
// Numbers with this few different values read better as values than as bands, such as ratings from 1 to 5.
const FEW_VALUES: usize = 8;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Histogram {
    // "number" or "date"; dates in milliseconds since the epoch.
    kind: &'static str,
    min: f64,
    max: f64,
    // Values in each of equal bands from min to max.
    counts: Vec<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValueCount {
    // Canonical Extended JSON.
    value: serde_json::Value,
    count: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnProfile {
    path: String,
    // Documents looked at, and those having the field (null included).
    documents: u64,
    present: u64,
    // Values by type as $type names them, most frequent first.
    types: Vec<(String, u64)>,
    histogram: Option<Histogram>,
    // The most frequent values, most frequent first, and how many different ones there are.
    top: Vec<ValueCount>,
    distinct: u64,
}

// The value at a dotted path through documents; None when it isn't there or the path crosses something else.
fn at<'a>(document: &'a Document, path: &str) -> Option<&'a Bson> {
    let mut segments = path.split('.');
    let mut current = document.get(segments.next()?)?;
    for segment in segments {
        current = current.as_document()?.get(segment)?;
    }
    Some(current)
}

fn measure(value: &Bson) -> Option<(&'static str, f64)> {
    match value {
        Bson::Int32(number) => Some(("number", f64::from(*number))),
        Bson::Int64(number) => Some(("number", *number as f64)),
        Bson::Double(number) if number.is_finite() => Some(("number", *number)),
        Bson::Decimal128(number) => number.to_string().parse().ok().map(|number| ("number", number)),
        Bson::DateTime(date) => Some(("date", date.timestamp_millis() as f64)),
        _ => None,
    }
}

pub fn profile(documents: &[Document], path: &str) -> ColumnProfile {
    let mut present = 0;
    let mut types: BTreeMap<&'static str, u64> = BTreeMap::new();
    let mut counts: HashMap<String, (Bson, u64)> = HashMap::new();
    let mut measured: Vec<(&'static str, f64)> = Vec::new();
    let mut not_null = 0;

    for document in documents {
        let Some(value) = at(document, path) else { continue };
        present += 1;
        *types.entry(type_name(value)).or_default() += 1;
        if !matches!(value, Bson::Null) {
            not_null += 1;
        }
        if let Some(measure) = measure(value) {
            measured.push(measure);
        }
        let key = value.clone().into_canonical_extjson().to_string();
        counts.entry(key).or_insert_with(|| (value.clone(), 0)).1 += 1;
    }

    let mut types: Vec<(String, u64)> = types.into_iter().map(|(name, count)| (name.to_string(), count)).collect();
    types.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let distinct = counts.len();
    let mut top: Vec<(Bson, u64)> = counts.into_values().collect();
    top.sort_by(|a, b| {
        b.1.cmp(&a.1).then_with(|| a.0.clone().into_canonical_extjson().to_string().cmp(&b.0.clone().into_canonical_extjson().to_string()))
    });
    top.truncate(TOP);

    // Bands for numbers and dates, when nearly every value is one and of the same kind, and there are enough
    // different values for bands to say more than the values themselves.
    let kind = measured.first().map(|(kind, _)| *kind);
    let one_kind = kind.is_some() && measured.iter().all(|(other, _)| Some(*other) == kind);
    let histogram = (one_kind && measured.len() * 10 >= not_null * 8 && distinct > FEW_VALUES).then(|| {
        let min = measured.iter().map(|(_, value)| *value).fold(f64::INFINITY, f64::min);
        let max = measured.iter().map(|(_, value)| *value).fold(f64::NEG_INFINITY, f64::max);
        let mut bands = vec![0; BANDS];
        for (_, value) in &measured {
            let band = if max > min { (((value - min) / (max - min)) * BANDS as f64) as usize } else { 0 };
            bands[band.min(BANDS - 1)] += 1;
        }
        Histogram { kind: kind.unwrap_or("number"), min, max, counts: bands }
    });

    ColumnProfile {
        path: path.to_string(),
        documents: documents.len() as u64,
        present,
        types,
        histogram,
        top: top.into_iter().map(|(value, count)| ValueCount { value: value.into_canonical_extjson(), count }).collect(),
        distinct: distinct as u64,
    }
}

// The fields' profiles, from a random sample of the documents the filter matches.
#[tauri::command]
pub async fn profile_columns(
    state: State<'_, AppState>,
    connection_id: String,
    database_name: String,
    collection_name: String,
    filter: Option<String>,
    fields: Vec<String>,
    sample: Option<i64>,
) -> Result<Vec<ColumnProfile>, String> {
    let filter = parse_document("filter", filter.as_deref())?.unwrap_or_default();
    let sample = sample.unwrap_or(DEFAULT_SAMPLE).clamp(1, MAX_SAMPLE);
    let collection = client_for(&state, &connection_id)?.database(&database_name).collection::<Document>(&collection_name);

    // Only the fields shown are read; by their first name, so that "a" and "a.b" never collide.
    let mut projection = Document::new();
    for field in &fields {
        projection.insert(field.split('.').next().unwrap_or(field), 1);
    }
    let mut pipeline = Vec::new();
    if !filter.is_empty() {
        pipeline.push(doc! { "$match": filter });
    }
    pipeline.push(doc! { "$sample": { "size": sample } });
    if !projection.is_empty() {
        pipeline.push(doc! { "$project": projection });
    }

    let mut cursor = collection
        .aggregate(pipeline)
        .allow_disk_use(true)
        .await
        .map_err(|error| server_errors::describe("read a sample", &error))?;
    let mut documents = Vec::new();
    while cursor.advance().await.map_err(|error| server_errors::describe("read a sample", &error))? {
        documents.push(cursor.deserialize_current().map_err(|error| error.to_string())?);
    }

    Ok(fields.iter().map(|field| profile(&documents, field)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use mongodb::bson::DateTime;

    #[test]
    fn a_field_s_presence_types_and_most_frequent_values_are_counted() {
        let documents = vec![
            doc! { "status": "paid", "address": { "city": "Rome" } },
            doc! { "status": "paid" },
            doc! { "status": "new" },
            doc! { "status": Bson::Null },
            doc! {},
        ];

        let status = profile(&documents, "status");
        assert_eq!((status.documents, status.present, status.distinct), (5, 4, 3));
        assert_eq!(status.types, vec![("string".to_string(), 3), ("null".to_string(), 1)]);
        assert_eq!(status.top[0], ValueCount { value: serde_json::json!("paid"), count: 2 });
        assert_eq!(status.histogram, None);

        assert_eq!(profile(&documents, "address.city").present, 1);
    }

    #[test]
    fn numbers_and_dates_with_many_values_are_put_in_bands() {
        let documents: Vec<Document> = (0..100).map(|n| doc! { "total": n, "at": DateTime::from_millis(n * 1000) }).collect();

        let total = profile(&documents, "total").histogram.unwrap();
        assert_eq!((total.kind, total.min, total.max), ("number", 0.0, 99.0));
        assert_eq!(total.counts.len(), BANDS);
        assert_eq!(total.counts.iter().sum::<u64>(), 100);
        assert_eq!(profile(&documents, "at").histogram.unwrap().kind, "date");

        // Few different values read better as values.
        let ratings: Vec<Document> = (0..100).map(|n| doc! { "stars": n % 5 }).collect();
        assert!(profile(&ratings, "stars").histogram.is_none());
    }
}
