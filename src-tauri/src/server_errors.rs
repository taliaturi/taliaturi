use mongodb::{
    bson::{doc, Bson, Document},
    error::{Error, ErrorKind, WriteFailure},
    Collection,
};
use serde::Serialize;

// Server errors put in plain words, and for a duplicate key, what is duplicated and by whom.
//
// A command fails with a string. When there is a duplicate to show, the string is a JSON object
// { "message": ..., "duplicate": ... } that the frontend reads back; otherwise it is the message alone.

const DUPLICATE_KEY: i32 = 11000;
const VALIDATION_FAILED: i32 = 121;
const UNAUTHORIZED: i32 = 13;
const TIME_LIMIT: i32 = 50;
// A replica set member that can't answer yet: starting, its set not initiated, or between elections.
const NOT_READY: [i32; 5] = [13436, 13435, 10107, 189, 91];

// What the server reported, whichever way the driver wraps it.
struct Reported<'a> {
    code: i32,
    message: &'a str,
    details: Option<&'a Document>,
}

fn reported(error: &Error) -> Option<Reported<'_>> {
    match error.kind.as_ref() {
        ErrorKind::Command(command) => Some(Reported { code: command.code, message: &command.message, details: None }),
        ErrorKind::Write(WriteFailure::WriteError(write)) => {
            Some(Reported { code: write.code, message: &write.message, details: write.details.as_ref() })
        }
        ErrorKind::Write(WriteFailure::WriteConcernError(concern)) => {
            Some(Reported { code: concern.code, message: &concern.message, details: concern.details.as_ref() })
        }
        ErrorKind::InsertMany(insert) => insert.write_errors.as_ref()?.first().map(|write| Reported {
            code: write.code,
            message: &write.message,
            details: write.details.as_ref(),
        }),
        _ => None,
    }
}

// Whether the server refused because the user's roles don't allow it.
pub fn is_unauthorized(error: &Error) -> bool {
    reported(error).is_some_and(|reported| reported.code == UNAUTHORIZED)
}

// "E11000 duplicate key error collection: shop.people index: email_1 dup key: { email: "a" }"
fn duplicate_parts(message: &str) -> (Option<&str>, Option<&str>) {
    let index = message
        .split_once(" index: ")
        .and_then(|(_, rest)| rest.split_whitespace().next());
    let key = message
        .split_once("dup key: ")
        .map(|(_, rest)| rest.trim().trim_start_matches('{').trim_end_matches('}').trim());

    (index, key)
}

// The rules a document broke, from the details of a validation failure, as "fields: a, b".
fn validation_text(details: Option<&Document>) -> String {
    let mut fields = Vec::new();

    let mut collect = |rule: &Document| {
        for property in rule.get_array("propertiesNotSatisfied").into_iter().flatten() {
            if let Some(name) = property.as_document().and_then(|property| property.get_str("propertyName").ok()) {
                fields.push(name.to_string());
            }
        }

        for missing in rule.get_array("missingProperties").into_iter().flatten() {
            if let Some(name) = missing.as_str() {
                fields.push(format!("{name} (missing)"));
            }
        }
    };

    // errInfo is { failingDocumentId, details: { operatorName, schemaRulesNotSatisfied: [...] } }.
    if let Some(schema) = details
        .and_then(|details| details.get_document("details").ok())
        .and_then(|details| details.get_array("schemaRulesNotSatisfied").ok())
    {
        for rule in schema.iter().filter_map(Bson::as_document) {
            collect(rule);
        }
    }

    if fields.is_empty() {
        "The collection's validation rules reject this document.".to_string()
    } else {
        format!("The collection's validation rules reject this document. Check: {}.", fields.join(", "))
    }
}

// The error in plain words, or None when the driver's own text is as good as it gets.
pub fn plain(error: &Error) -> Option<String> {
    match error.kind.as_ref() {
        ErrorKind::ServerSelection { .. } | ErrorKind::Io(_) | ErrorKind::ConnectionPoolCleared { .. } => {
            return Some(
                "Taliaturi can't reach the server. Check that it is running, and that the network or VPN lets this computer reach it."
                    .to_string(),
            );
        }
        ErrorKind::Authentication { .. } => {
            return Some("The server refused the user name or password, or the database it checks them against (authSource).".to_string());
        }
        _ => {}
    }

    let reported = reported(error)?;

    Some(match reported.code {
        DUPLICATE_KEY => match duplicate_parts(reported.message) {
            // A missing field counts as null in a unique index: only one document may lack it.
            (Some(index), Some(key)) if key.ends_with(": null") => format!(
                "Another document also has no value for {}, and the unique index {index} counts a missing field as null, so it allows only one document without it.",
                key.trim_end_matches(": null")
            ),
            (Some(index), Some(key)) => format!(
                "Another document already has {key}, and the unique index {index} allows each value only once."
            ),
            _ => "Another document already has this value, in a field whose index allows each value only once.".to_string(),
        },
        VALIDATION_FAILED => validation_text(reported.details),
        UNAUTHORIZED => unauthorized_text(reported.message),
        code if NOT_READY.contains(&code) => "The server can't answer yet: it is a replica set member that is neither primary nor secondary, still starting or in an election, or its replica set has not been initiated.".to_string(),
        TIME_LIMIT => "The server stopped it because it took too long. Narrow the filter, or add an index it can use.".to_string(),
        _ => return None,
    })
}

// Without a user, the server answers as if the user lacked a role: say what is really missing.
fn unauthorized_text(message: &str) -> String {
    if message.contains("requires authentication") {
        "The server asks for a user name and password: enter them in the connection.".to_string()
    } else {
        format!("Your user isn't allowed to do this. Ask an administrator for a role that permits it. ({message})")
    }
}

// "Failed to <action>: " followed by the error in plain words when there are some, with its code.
// Otherwise the server's own message, never the driver's dump of the whole reply.
pub fn describe(action: &str, error: &Error) -> String {
    match (plain(error), reported(error)) {
        (Some(text), Some(reported)) => format!("Failed to {action}: {text} (MongoDB error {})", reported.code),
        (Some(text), None) => format!("Failed to {action}: {text}"),
        (None, Some(reported)) => format!("Failed to {action}: {} (MongoDB error {})", reported.message, reported.code),
        (None, None) => format!("Failed to {action}: {error}"),
    }
}

// True when every value of a duplicate is null: the documents lack the fields rather than share a value.
pub fn all_null(values: &serde_json::Value) -> bool {
    values.as_object().is_some_and(|values| values.values().all(serde_json::Value::is_null))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Duplicate {
    pub index: String,
    // The fields of the index and the values they share, as canonical Extended JSON:
    // filtering on them shows the documents involved.
    pub values: serde_json::Value,
    // The _id of the document that already holds the values, when one write collided with it.
    pub holder: Option<serde_json::Value>,
    // How many documents share the values, when an index could not be built because of them.
    pub count: Option<u64>,
}

#[derive(Serialize)]
struct Failure<'a> {
    message: &'a str,
    duplicate: &'a Duplicate,
}

pub fn with_duplicate(message: String, duplicate: Option<Duplicate>) -> String {
    match duplicate {
        Some(duplicate) => serde_json::to_string(&Failure { message: &message, duplicate: &duplicate }).unwrap_or(message),
        None => message,
    }
}

// The value at a dotted path, through documents only; None when the path crosses an array.
// A missing field reads as null, which is what a unique index holds for it.
pub fn value_at(document: &Document, path: &str) -> Option<Bson> {
    let mut current = Bson::Document(document.clone());

    for segment in path.split('.') {
        current = match current {
            Bson::Document(inner) => inner.get(segment).cloned().unwrap_or(Bson::Null),
            Bson::Null => Bson::Null,
            _ => return None,
        };
    }

    match current {
        Bson::Array(_) => None,
        value => Some(value),
    }
}

// Sets a dotted path, making the documents on the way; None when the path goes through something else.
pub fn with_value_at(mut document: Document, path: &str, value: Bson) -> Option<Document> {
    fn set(document: &mut Document, segments: &[&str], value: Bson) -> Option<()> {
        let (first, rest) = segments.split_first()?;

        if rest.is_empty() {
            document.insert(*first, value);
            return Some(());
        }

        let child = document.entry(first.to_string()).or_insert_with(|| Bson::Document(Document::new()));
        match child {
            Bson::Document(inner) => set(inner, rest, value),
            _ => None,
        }
    }

    let segments: Vec<&str> = path.split('.').collect();
    set(&mut document, &segments, value)?;
    Some(document)
}

fn duplicate_index(error: &Error) -> Option<String> {
    let reported = reported(error)?;
    if reported.code != DUPLICATE_KEY {
        return None;
    }

    duplicate_parts(reported.message).0.map(str::to_string)
}

async fn index_keys(collection: &Collection<Document>, index: &str) -> Option<Document> {
    let mut cursor = collection.list_indexes().await.ok()?;

    while cursor.advance().await.ok()? {
        let model = cursor.deserialize_current().ok()?;
        if model.options.as_ref().and_then(|options| options.name.as_deref()) == Some(index) {
            return Some(model.keys);
        }
    }

    None
}

// For a write refused over a duplicate key: the values `would_be` shares with another document, and that document.
pub async fn duplicate_of(collection: &Collection<Document>, error: &Error, would_be: &Document) -> Option<Duplicate> {
    let index = duplicate_index(error)?;
    let keys = index_keys(collection, &index).await?;

    let mut values = Document::new();
    for (field, _) in keys.iter() {
        values.insert(field, value_at(would_be, field)?);
    }

    let mut others = values.clone();
    if let Some(id) = would_be.get("_id").filter(|_| !keys.contains_key("_id")) {
        others.insert("_id", doc! { "$ne": id.clone() });
    }

    let holder = collection
        .find_one(others)
        .projection(doc! { "_id": 1 })
        .await
        .ok()
        .flatten()
        .and_then(|document| document.get("_id").cloned())
        .map(Bson::into_canonical_extjson);

    Some(Duplicate { index, values: Bson::Document(values).into_canonical_extjson(), holder, count: None })
}

// For a unique index that could not be built: one set of values several documents share, and how many do.
pub async fn repeated_values(collection: &Collection<Document>, error: &Error, keys: &Document, index: &str) -> Option<Duplicate> {
    reported(error).filter(|reported| reported.code == DUPLICATE_KEY)?;

    let mut group = Document::new();
    for (field, _) in keys.iter() {
        group.insert(field.replace('.', "\u{1}"), format!("${field}"));
    }

    let pipeline = [
        doc! { "$group": { "_id": group, "count": { "$sum": 1 } } },
        doc! { "$match": { "count": { "$gt": 1 } } },
        doc! { "$limit": 1 },
    ];

    let mut cursor = collection.aggregate(pipeline).await.ok()?;
    if !cursor.advance().await.ok()? {
        return None;
    }

    let found: Document = cursor.deserialize_current().ok()?;
    let shared = found.get_document("_id").ok()?;

    let mut values = Document::new();
    for (field, _) in keys.iter() {
        values.insert(field, shared.get(field.replace('.', "\u{1}")).cloned().unwrap_or(Bson::Null));
    }

    Some(Duplicate {
        index: index.to_string(),
        values: Bson::Document(values).into_canonical_extjson(),
        holder: None,
        count: crate::indexes::as_number(found.get("count")?).map(|count| count as u64),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_key_messages_give_the_index_and_the_key() {
        let message = r#"E11000 duplicate key error collection: shop.people index: email_1 dup key: { email: "ada@example.com" }"#;

        assert_eq!(duplicate_parts(message), (Some("email_1"), Some(r#"email: "ada@example.com""#)));
        assert_eq!(duplicate_parts("something else"), (None, None));
    }

    #[test]
    fn a_server_asking_for_a_password_is_not_taken_for_a_missing_role() {
        assert_eq!(
            unauthorized_text("Command listDatabases requires authentication"),
            "The server asks for a user name and password: enter them in the connection."
        );
        assert!(unauthorized_text("not authorized on shop to execute command { find: \"orders\" }").starts_with("Your user isn't allowed"));
    }

    #[test]
    fn command_errors_give_the_servers_message_not_its_whole_reply() {
        let error: Error = ErrorKind::Command(
            serde_json::from_value(serde_json::json!({ "code": 2, "codeName": "BadValue", "errmsg": "unknown operator: $foo" })).unwrap(),
        )
        .into();
        assert_eq!(describe("find", &error), "Failed to find: unknown operator: $foo (MongoDB error 2)");

        let not_ready: Error = ErrorKind::Command(
            serde_json::from_value(serde_json::json!({ "code": 13436, "codeName": "NotPrimaryOrSecondary", "errmsg": "node is not in primary or recovering state" })).unwrap(),
        )
        .into();
        assert!(describe("connect", &not_ready).starts_with("Failed to connect: The server can't answer yet"));
    }

    #[test]
    fn validation_details_name_the_fields() {
        let details = doc! {
            "failingDocumentId": 1,
            "details": {
                "operatorName": "$jsonSchema",
                "schemaRulesNotSatisfied": [
                    { "operatorName": "properties", "propertiesNotSatisfied": [{ "propertyName": "age" }] },
                    { "operatorName": "required", "missingProperties": ["email"] },
                ],
            },
        };

        assert_eq!(
            validation_text(Some(&details)),
            "The collection's validation rules reject this document. Check: age, email (missing)."
        );
        assert_eq!(validation_text(None), "The collection's validation rules reject this document.");
    }

    #[test]
    fn values_are_read_and_written_along_dotted_paths() {
        let document = doc! { "a": { "b": 1 }, "list": [1, 2] };

        assert_eq!(value_at(&document, "a.b"), Some(Bson::Int32(1)));
        assert_eq!(value_at(&document, "a.missing"), Some(Bson::Null));
        assert_eq!(value_at(&document, "nowhere.deep"), Some(Bson::Null));
        assert_eq!(value_at(&document, "list"), None);
        assert_eq!(value_at(&document, "a.b.c"), None);

        assert_eq!(with_value_at(document.clone(), "a.c", Bson::from("x")).unwrap(), doc! { "a": { "b": 1, "c": "x" }, "list": [1, 2] });
        assert_eq!(with_value_at(Document::new(), "x.y", Bson::from(2)).unwrap(), doc! { "x": { "y": 2 } });
        assert!(with_value_at(document, "list.0", Bson::from(5)).is_none());
    }

    #[test]
    fn a_failure_with_a_duplicate_travels_as_json() {
        let duplicate = Duplicate {
            index: "email_1".to_string(),
            values: serde_json::json!({ "email": "a" }),
            holder: Some(serde_json::json!(7)),
            count: None,
        };

        let text = with_duplicate("Failed".to_string(), Some(duplicate));
        let read: serde_json::Value = serde_json::from_str(&text).unwrap();

        assert_eq!(read["message"], "Failed");
        assert_eq!(read["duplicate"]["values"]["email"], "a");
        assert_eq!(with_duplicate("Plain".to_string(), None), "Plain");
    }
}
