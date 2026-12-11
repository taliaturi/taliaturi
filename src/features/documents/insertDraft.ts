import type { EJson } from "../../services/mongoApiService";
import { draftFromValue, newEntry, type CompositeDraft, type CompositeEntry, type TypedDraft } from "./composite";
import { EDIT_TYPES, type EditType } from "./edit";
import type { FieldInfo } from "./filter";

// The type a new value of a field gets: the first one seen that can be typed in, objects and arrays
// as fields; String when nothing better is known.
function typeOf(types: string[]): EditType | "Object" | "Array" {
  for (const type of types) {
    if (type === "Object" || type === "Array") return type;
    if (type !== "Null" && (EDIT_TYPES as readonly string[]).includes(type)) return type as EditType;
  }
  return "String";
}

// The form a new document starts with: a row for every field the collection's documents have, objects
// with their own fields inside, each empty and of its usual type, waiting to be filled in.
export function templateDraft(fields: FieldInfo[]): CompositeDraft {
  // Fields under an array's items stay out: they have nowhere to go until an item is added.
  const build = (prefix: string): CompositeEntry[] =>
    fields
      .filter((field) => {
        if (field.path === "_id") return false;
        const parent = field.path.lastIndexOf(".") < 0 ? "" : field.path.slice(0, field.path.lastIndexOf("."));
        return parent === prefix;
      })
      .map((field) => {
        const name = prefix === "" ? field.path : field.path.slice(prefix.length + 1);
        const type = typeOf(field.types);
        const draft: TypedDraft =
          type === "Object"
            ? { type: "JSON", text: "", composite: { kind: "object", entries: build(field.path) } }
            : type === "Array"
              ? { type: "JSON", text: "", composite: { kind: "array", entries: [] } }
              : { type, text: "" };
        return { ...newEntry(draft), name };
      });

  const entries = build("");
  // Without any field known, one empty row shows what to fill in.
  return { kind: "object", entries: entries.length > 0 ? entries : [newEntry()] };
}

// The document's rows as typed, without those still as the template left them: an empty field
// isn't inserted, nor an object all of whose fields were left empty, nor an array left without items.
export function withoutUntouched(composite: CompositeDraft, template: CompositeDraft): CompositeDraft {
  const original = new Map<number, CompositeEntry>();
  const collect = (draft: CompositeDraft) =>
    draft.entries.forEach((entry) => {
      original.set(entry.id, entry);
      if (entry.draft.composite) collect(entry.draft.composite);
    });
  collect(template);

  const prune = (draft: CompositeDraft): CompositeDraft => ({
    ...draft,
    entries: draft.entries.flatMap((entry) => {
      const before = original.get(entry.id);
      if (!before) {
        // A row added by hand is inserted, unless it was left blank altogether.
        const blank = entry.name.trim() === "" && entry.draft.type === "String" && entry.draft.text === "";
        return blank ? [] : [pruneInside(entry)];
      }
      if (entry.name !== before.name) return [pruneInside(entry)];

      const inner = entry.draft.composite;
      if (inner) {
        const kept = prune(inner);
        return kept.entries.length > 0 ? [{ ...entry, draft: { ...entry.draft, composite: kept } }] : [];
      }

      const untouched = entry.draft.type === before.draft.type && entry.draft.text === "" && !entry.draft.kept;
      return untouched ? [] : [entry];
    }),
  });
  const pruneInside = (entry: CompositeEntry): CompositeEntry =>
    entry.draft.composite ? { ...entry, draft: { ...entry.draft, composite: prune(entry.draft.composite) } } : entry;

  return prune(composite);
}

// A document written as Extended JSON, as rows to go on filling in; nothing in it is marked as changed.
export function draftOfDocument(document: { [key: string]: EJson }): CompositeDraft {
  const fresh = (draft: CompositeDraft): CompositeDraft => ({
    kind: draft.kind,
    entries: draft.entries.map((entry) => {
      const inner = entry.draft.composite;
      const { original: _original, ...draftRest } = entry.draft;
      return {
        id: entry.id,
        name: entry.name,
        draft: inner ? { ...draftRest, composite: fresh(inner) } : draftRest,
      };
    }),
  });
  const composite = draftFromValue(document).composite;
  return composite && composite.entries.length > 0 ? fresh(composite) : { kind: "object", entries: [newEntry()] };
}
