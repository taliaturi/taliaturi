use mongodb::bson::{doc, Bson, Document};

// Working out what an update would do without doing it: the update is turned into aggregation stages, which the
// server runs on a sample of the documents it matches, reading only. The result is what the update would leave,
// computed by MongoDB itself; what can't be turned into stages is said instead of guessed.

// The stages that make a document what `update` would make it, or why that can't be worked out.
pub fn stages_for(update: &Bson) -> Result<Vec<Document>, String> {
    match update {
        // A pipeline update already is made of aggregation stages.
        Bson::Array(stages) => stages
            .iter()
            .map(|stage| stage.as_document().cloned().ok_or_else(|| "An update pipeline is a list of stages".to_string()))
            .collect(),
        Bson::Document(update) => operator_stages(update),
        _ => Err("The update must be a document or a pipeline".to_string()),
    }
}

// A value as it is, never read as a field path or an expression.
fn literal(value: &Bson) -> Bson {
    Bson::Document(doc! { "$literal": value.clone() })
}

fn field(path: &str) -> Bson {
    Bson::String(format!("${path}"))
}

// A field that isn't there, as the update operators see it.
fn missing(path: &str) -> Document {
    doc! { "$eq": [{ "$type": field(path) }, "missing"] }
}

// Paths the stages can't follow as an update would: array positions and the positional operators.
fn plain(path: &str) -> Result<(), String> {
    if path.split('.').any(|segment| segment.starts_with('$') || segment.parse::<usize>().is_ok()) {
        Err(format!("{path} goes through an array position, which the preview can't follow"))
    } else {
        Ok(())
    }
}

fn operator_stages(update: &Document) -> Result<Vec<Document>, String> {
    let mut stages = Vec::new();

    for (operator, fields) in update {
        let fields = fields.as_document().ok_or_else(|| format!("{operator} takes a document of fields"))?;
        let mut set = Document::new();
        let mut unset: Vec<Bson> = Vec::new();

        for (path, value) in fields {
            plain(path)?;
            match operator.as_str() {
                "$set" => {
                    set.insert(path, literal(value));
                }
                "$unset" => unset.push(Bson::String(path.clone())),
                "$inc" => {
                    set.insert(path, doc! { "$add": [{ "$ifNull": [field(path), 0] }, value.clone()] });
                }
                "$mul" => {
                    set.insert(path, doc! { "$multiply": [{ "$ifNull": [field(path), 0] }, value.clone()] });
                }
                "$min" | "$max" => {
                    let compare = if operator == "$min" { "$min" } else { "$max" };
                    set.insert(
                        path,
                        doc! { "$cond": [missing(path), literal(value), { compare: [field(path), literal(value)] }] },
                    );
                }
                "$currentDate" => {
                    if matches!(value, Bson::Document(kind) if kind.get_str("$type").ok() == Some("timestamp")) {
                        return Err("$currentDate as a timestamp can't be previewed".to_string());
                    }
                    set.insert(path, "$$NOW");
                }
                "$rename" => {
                    let to = value.as_str().ok_or_else(|| "$rename takes the new name of each field, in quotes".to_string())?;
                    plain(to)?;
                    // Only a field that is there moves; one that isn't leaves the target as it was.
                    stages.push(doc! { "$set": { to: { "$cond": [missing(path), field(to), field(path)] } } });
                    stages.push(doc! { "$unset": path });
                }
                "$push" | "$addToSet" => {
                    let items = match value {
                        Bson::Document(each) if each.contains_key("$each") => {
                            if each.keys().any(|key| key != "$each") {
                                return Err(format!("{operator} with $slice, $sort or $position can't be previewed"));
                            }
                            each.get_array("$each").map_err(|_| "$each takes a list".to_string())?.clone()
                        }
                        other => vec![other.clone()],
                    };
                    let current = doc! { "$ifNull": [field(path), []] };
                    set.insert(
                        path,
                        if operator == "$push" {
                            doc! { "$concatArrays": [current, literal(&Bson::Array(items))] }
                        } else {
                            // Added in order, each only when not there already.
                            doc! { "$reduce": {
                                "input": literal(&Bson::Array(items)),
                                "initialValue": current,
                                "in": { "$cond": [{ "$in": ["$$this", "$$value"] }, "$$value", { "$concatArrays": ["$$value", ["$$this"]] }] },
                            } }
                        },
                    );
                }
                "$pull" => {
                    if matches!(value, Bson::Document(condition) if condition.keys().any(|key| key.starts_with('$'))) {
                        return Err("$pull with a condition can't be previewed; only $pull of a value can".to_string());
                    }
                    set.insert(
                        path,
                        doc! { "$cond": [
                            { "$isArray": field(path) },
                            { "$filter": { "input": field(path), "cond": { "$ne": ["$$this", literal(value)] } } },
                            field(path),
                        ] },
                    );
                }
                // Applies only when an upsert inserts.
                "$setOnInsert" => {}
                other => return Err(format!("{other} can't be previewed")),
            }
        }

        if !set.is_empty() {
            stages.push(doc! { "$set": set });
        }
        if !unset.is_empty() {
            stages.push(doc! { "$unset": unset });
        }
    }

    Ok(stages)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operators_become_stages_with_values_taken_as_they_are() {
        let stages = stages_for(&Bson::Document(doc! { "$set": { "status": "$paid" }, "$inc": { "visits": 1 }, "$unset": { "draft": "" } })).unwrap();
        assert_eq!(
            stages,
            vec![
                doc! { "$set": { "status": { "$literal": "$paid" } } },
                doc! { "$set": { "visits": { "$add": [{ "$ifNull": ["$visits", 0] }, 1] } } },
                doc! { "$unset": ["draft"] },
            ]
        );
    }

    #[test]
    fn a_pipeline_update_is_its_own_stages() {
        let pipeline = Bson::Array(vec![Bson::Document(doc! { "$set": { "a": 1 } })]);
        assert_eq!(stages_for(&pipeline).unwrap(), vec![doc! { "$set": { "a": 1 } }]);
    }

    #[test]
    fn what_can_t_be_previewed_says_why() {
        assert!(stages_for(&Bson::Document(doc! { "$set": { "items.$[].qty": 0 } })).unwrap_err().contains("array position"));
        assert!(stages_for(&Bson::Document(doc! { "$set": { "items.0.qty": 0 } })).unwrap_err().contains("array position"));
        assert!(stages_for(&Bson::Document(doc! { "$pull": { "tags": { "$in": ["a"] } } })).unwrap_err().contains("condition"));
        assert!(stages_for(&Bson::Document(doc! { "$bit": { "flags": { "and": 1 } } })).unwrap_err().contains("$bit"));
    }
}
