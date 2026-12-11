import type { EJson } from "../../services/mongoApiService";
import { draftFromValue, insertBeside, newEntry, type CompositeDraft } from "./composite";
import { sameValue, withoutId } from "./edit";

type EJsonDocument = { [key: string]: EJson };

// A document edited in place: its fields as rows, compared with the document as it was read.
export function documentDraft(document: EJsonDocument): CompositeDraft {
  const composite = draftFromValue(withoutId(document)).composite;
  return composite ?? { kind: "object", entries: [], original: {} };
}

// A document's draft with an empty field right before or after the value at `location` ("a.b.0"),
// and the new field's id; null when there is no such value. The _id isn't among the rows: a field
// after it comes first, and none goes before it.
export function insertInDocument(
  composite: CompositeDraft,
  location: string,
  position: "before" | "after",
): { composite: CompositeDraft; id: number } | null {
  if (location === "_id") {
    if (position === "before") return null;
    const entry = newEntry();
    return { composite: { ...composite, entries: [entry, ...composite.entries] }, id: entry.id };
  }

  return insertBeside(composite, location.split("."), position);
}

const differs = (a: EJson | undefined, b: EJson | undefined) =>
  a === undefined || b === undefined ? a !== b : !sameValue(a, b);

// The top-level fields an edit changes, adds or removes. A rename counts as both names.
export function changedFields(original: EJsonDocument, edited: EJsonDocument): string[] {
  const names = new Set([...Object.keys(original), ...Object.keys(edited)]);
  names.delete("_id");
  return [...names].filter((name) => differs(original[name], edited[name]));
}

// A field the edit changes that was also changed elsewhere since the document was read.
export interface FieldConflict {
  field: string;
  // Undefined where the field is absent.
  read: EJson | undefined;
  now: EJson | undefined;
  mine: EJson | undefined;
}

export function conflicts(original: EJsonDocument, edited: EJsonDocument, current: EJsonDocument): FieldConflict[] {
  return changedFields(original, edited)
    .filter((field) => differs(original[field], current[field]))
    .map((field) => ({ field, read: original[field], now: current[field], mine: edited[field] }));
}

// The edit applied to the document as it is now: the fields it changed take the edited values, the
// others keep what they hold now, fields added elsewhere stay, at the end. The edited order is kept.
export function rebase(original: EJsonDocument, edited: EJsonDocument, current: EJsonDocument): EJsonDocument {
  const mine = new Set(changedFields(original, edited));
  const result: EJsonDocument = { _id: current._id };

  for (const [name, value] of Object.entries(edited)) {
    if (name === "_id") continue;
    if (mine.has(name)) result[name] = value;
    else if (name in current) result[name] = current[name];
  }

  for (const [name, value] of Object.entries(current)) {
    if (!(name in result) && !(name in original) && !mine.has(name)) result[name] = value;
  }

  return result;
}

// Whether a write was refused because what it was based on has changed since it was read.
export const isChangedSince = (message: string) =>
  message.includes("since it was loaded") || message.includes("changed elsewhere");
