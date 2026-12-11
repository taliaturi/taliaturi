import { classify } from "../../lib/ejson";
import type { EJson } from "../../services/mongoApiService";
import { editTypeOf, parseTyped, sameValue, textForEdit, type EditType } from "./edit";
import type { ParsedValue } from "./filter";

// An object or an array built field by field, so it can be written without knowing JSON. Each field
// or item is a typed value of its own, and may itself be an object or an array.
export type CompositeKind = "object" | "array";

export interface TypedDraft {
  type: EditType;
  text: string;
  // For an object or an array edited as fields; without it, `text` holds them as JSON.
  composite?: CompositeDraft;
  // A value with no text form to edit (binary data, a regular expression…), kept as it is.
  kept?: EJson;
  // What an object or array written as JSON held when editing started, so that switching back to
  // fields still shows what changed.
  original?: EJson;
}

export interface CompositeEntry {
  // Stable across edits, to key the rows.
  id: number;
  // Unused in an array.
  name: string;
  draft: TypedDraft;
  // The name (or position, in an array) the row had when editing started; absent for a row added since.
  origin?: string;
}

export interface CompositeDraft {
  kind: CompositeKind;
  entries: CompositeEntry[];
  // What the object or array held when editing started; absent for one created during the edit.
  original?: { [key: string]: EJson } | EJson[];
}

let lastId = 0;

export const newEntry = (draft: TypedDraft = { type: "String", text: "" }): CompositeEntry => ({
  id: ++lastId,
  name: "",
  draft,
});

// A new object or array starts with one empty row, so it shows what to fill in.
export const newComposite = (kind: CompositeKind): TypedDraft => ({
  type: "JSON",
  text: "",
  composite: { kind, entries: [newEntry()] },
});

// The draft to edit a value with; objects and arrays as fields.
export function draftFromValue(value: EJson): TypedDraft {
  return draftAgainst(value, value);
}

// The draft of `value`, its rows matched with what `original` held (undefined: nothing to match).
function draftAgainst(value: EJson, original: EJson | undefined): TypedDraft {
  const type = editTypeOf(value);

  if (type === null) return { type: "Null", text: "", kept: value };
  if (type !== "JSON") return { type, text: textForEdit(value, type) };

  return { type, text: "", composite: compositeAgainst(value, original) };
}

function compositeAgainst(value: EJson, original: EJson | undefined): CompositeDraft {
  const classified = classify(value);
  const kind: CompositeKind = classified.kind === "array" ? "array" : "object";
  const before = classify(original === undefined ? null : original);
  const comparable = original !== undefined && before.kind === classified.kind;

  const pairs: [string, EJson][] =
    classified.kind === "object"
      ? classified.entries
      : classified.kind === "array"
        ? classified.items.map((item, index) => [String(index), item])
        : [];

  const originalAt = (key: string): EJson | undefined => {
    if (!comparable) return undefined;
    if (before.kind === "object") return before.entries.find(([name]) => name === key)?.[1];
    if (before.kind === "array") return before.items[Number(key)];
    return undefined;
  };

  const entries = pairs.map(([key, item]) => {
    const was = originalAt(key);
    return {
      ...newEntry(draftAgainst(item, was)),
      name: kind === "object" ? key : "",
      origin: was === undefined ? undefined : key,
    };
  });

  return {
    kind,
    entries,
    original: comparable ? (original as { [key: string]: EJson } | EJson[]) : undefined,
  };
}

const fail = (error: string): ParsedValue => ({ ok: false, error });

// The boolean select shows "true" before the user touches it.
export function parseDraft(draft: TypedDraft): ParsedValue {
  return parseAt(draft, "");
}

function parseAt({ type, text, composite, kept }: TypedDraft, path: string): ParsedValue {
  if (kept !== undefined) return { ok: true, value: kept };
  if (type === "JSON" && composite) return parseComposite(composite, path);

  const parsed = parseTyped(type === "Boolean" && text === "" ? "true" : text, type);
  return parsed.ok || path === "" ? parsed : fail(`${path}: ${parsed.error}`);
}

function parseComposite({ kind, entries }: CompositeDraft, path: string): ParsedValue {
  const inside = (segment: string) => (path === "" ? segment : `${path}.${segment}`);

  if (kind === "array") {
    const items: EJson[] = [];

    for (const [index, entry] of entries.entries()) {
      const parsed = parseAt(entry.draft, inside(String(index)));
      if (!parsed.ok) return parsed;
      items.push(parsed.value);
    }

    return { ok: true, value: items };
  }

  const object: { [key: string]: EJson } = {};

  for (const [index, entry] of entries.entries()) {
    const name = entry.name.trim();
    const where = path === "" ? `Field ${index + 1}` : `${path}, field ${index + 1}`;

    if (name === "") return fail(`${where} needs a name`);
    if (name.startsWith("$")) return fail(`${where}: a field name can't start with $`);
    if (name.includes(".")) return fail(`${where}: a field name can't contain a dot; add an Object inside instead`);
    if (name in object) return fail(`"${inside(name)}" appears twice`);

    const parsed = parseAt(entry.draft, inside(name));
    if (!parsed.ok) return parsed;
    object[name] = parsed.value;
  }

  return { ok: true, value: object };
}

// What became of a row since editing started.
export type EntryStatus = "same" | "changed" | "added";

const originalOf = (composite: CompositeDraft, origin: string): EJson | undefined => {
  const { original } = composite;
  if (original === undefined) return undefined;
  return Array.isArray(original) ? original[Number(origin)] : original[origin];
};

export function entryStatus(composite: CompositeDraft, entry: CompositeEntry): EntryStatus {
  // Nothing to compare with: an object or array created during the edit.
  if (composite.original === undefined) return "same";
  if (entry.origin === undefined) return "added";
  if (composite.kind === "object" && entry.name.trim() !== entry.origin) return "changed";
  // An object or array still edited as fields shows its changes on its own rows.
  if (entry.draft.composite?.original !== undefined) return "same";

  const parsed = parseDraft(entry.draft);
  return parsed.ok && sameValue(parsed.value, originalOf(composite, entry.origin) ?? null) ? "same" : "changed";
}

// The rows there were when editing started and that have been removed since, with their value.
export function removedEntries(composite: CompositeDraft): { origin: string; value: EJson }[] {
  const { original } = composite;
  if (original === undefined) return [];

  const kept = new Set(composite.entries.map((entry) => entry.origin));
  const pairs: [string, EJson][] = Array.isArray(original)
    ? original.map((item, index) => [String(index), item])
    : Object.entries(original);

  return pairs.filter(([origin]) => !kept.has(origin)).map(([origin, value]) => ({ origin, value }));
}

// Puts a row back as it was when editing started.
export function revertEntry(composite: CompositeDraft, id: number): CompositeDraft {
  return {
    ...composite,
    entries: composite.entries.map((entry) => {
      if (entry.id !== id || entry.origin === undefined) return entry;
      const value = originalOf(composite, entry.origin) ?? null;
      return { ...entry, name: composite.kind === "object" ? entry.origin : "", draft: draftFromValue(value) };
    }),
  };
}

// Brings a removed row back, as near to its old place as the rows around it allow.
export function restoreEntry(composite: CompositeDraft, origin: string): CompositeDraft {
  const { original } = composite;
  if (original === undefined) return composite;

  const order = Array.isArray(original) ? original.map((_, index) => String(index)) : Object.keys(original);
  const value = originalOf(composite, origin) ?? null;
  const restored = { ...newEntry(draftFromValue(value)), name: composite.kind === "object" ? origin : "", origin };

  // After the last row that came before it originally.
  const earlier = new Set(order.slice(0, order.indexOf(origin)));
  let at = 0;
  composite.entries.forEach((entry, index) => {
    if (entry.origin !== undefined && earlier.has(entry.origin)) at = index + 1;
  });

  const entries = [...composite.entries];
  entries.splice(at, 0, restored);
  return { ...composite, entries };
}

// Adds an empty row right after another one; returns the new row's id with the result.
export function insertAfter(composite: CompositeDraft, id: number): { composite: CompositeDraft; id: number } {
  const entry = newEntry();
  const at = composite.entries.findIndex((other) => other.id === id) + 1;
  const entries = [...composite.entries];
  entries.splice(at, 0, entry);
  return { composite: { ...composite, entries }, id: entry.id };
}

// How many rows were changed, added or removed, at every depth.
export function changeCount(composite: CompositeDraft): number {
  if (composite.original === undefined) return 0;

  let count = removedEntries(composite).length;
  for (const entry of composite.entries) {
    const status = entryStatus(composite, entry);
    if (status !== "same") count += 1;
    if (entry.draft.composite && status !== "added") count += changeCount(entry.draft.composite);
  }
  return count;
}

// Whether nothing has been typed into the fields yet.
function isBlank({ entries }: CompositeDraft): boolean {
  return entries.every(
    ({ name, draft }) =>
      name.trim() === "" && (draft.composite ? isBlank(draft.composite) : draft.type === "String" && draft.text === ""),
  );
}

// Switching an object or array written as fields to JSON text. Null while the fields don't make a value.
export function compositeToText(draft: TypedDraft): TypedDraft | null {
  if (!draft.composite) return draft;

  const original = draft.composite.original;
  if (isBlank(draft.composite)) return { type: "JSON", text: draft.composite.kind === "array" ? "[]" : "{}", original };

  const parsed = parseDraft(draft);
  return parsed.ok ? { type: "JSON", text: JSON.stringify(parsed.value, null, 2), original } : null;
}

// Switching JSON text to fields, or the reason it can't be.
export function textToComposite(draft: TypedDraft): { ok: true; draft: TypedDraft } | { ok: false; error: string } {
  const parsed = parseTyped(draft.text, "JSON");
  if (!parsed.ok) return parsed;

  return { ok: true, draft: { type: "JSON", text: "", composite: compositeAgainst(parsed.value, draft.original) } };
}

// Whether a draft is an array: from its fields, or from the JSON text it starts with.
export function isArrayDraft(draft: TypedDraft): boolean {
  return draft.composite ? draft.composite.kind === "array" : draft.text.trimStart().startsWith("[");
}

// Adds an empty row right before or after the row at `path` (names, or positions in arrays, as they
// were when editing started), at any depth; returns the new row's id with the result, or null when
// there is no such row.
export function insertBeside(
  composite: CompositeDraft,
  path: string[],
  position: "before" | "after",
): { composite: CompositeDraft; id: number } | null {
  const [head, ...rest] = path;
  const at = composite.entries.findIndex((entry) => entry.origin === head);

  if (rest.length === 0) {
    if (at < 0) return null;
    const entry = newEntry();
    const entries = [...composite.entries];
    entries.splice(position === "before" ? at : at + 1, 0, entry);
    return { composite: { ...composite, entries }, id: entry.id };
  }

  const inner = at < 0 ? undefined : composite.entries[at].draft.composite;
  const result = inner && insertBeside(inner, rest, position);
  if (!result) return null;

  const entries = composite.entries.map((entry, index) =>
    index === at ? { ...entry, draft: { ...entry.draft, composite: result.composite } } : entry,
  );
  return { composite: { ...composite, entries }, id: result.id };
}
