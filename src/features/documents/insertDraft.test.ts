import { describe, expect, it } from "vitest";
import { newEntry, parseDraft, type CompositeDraft, type CompositeEntry } from "./composite";
import { draftOfDocument, templateDraft, withoutUntouched } from "./insertDraft";

const FIELDS = [
  { path: "_id", types: ["ObjectId"] },
  { path: "name", types: ["String"] },
  { path: "qty", types: ["Null", "Int32"] },
  { path: "active", types: ["Boolean"] },
  { path: "customer", types: ["Object"] },
  { path: "customer.city", types: ["String"] },
  { path: "items", types: ["Array"] },
  { path: "items.sku", types: ["String"] },
  { path: "createdAt", types: ["Date"] },
];

const shape = (composite: CompositeDraft): unknown =>
  composite.entries.map((entry) =>
    entry.draft.composite
      ? [entry.name, shape(entry.draft.composite)]
      : [entry.name, entry.draft.type, entry.draft.text],
  );

const value = (composite: CompositeDraft) => parseDraft({ type: "JSON", text: "", composite });

// The template with the row named `name` (at the top) changed.
const filled = (template: CompositeDraft, name: string, change: (entry: CompositeEntry) => CompositeEntry) => ({
  ...template,
  entries: template.entries.map((entry) => (entry.name === name ? change(entry) : entry)),
});

describe("a new document's form", () => {
  it("has a row for every field, empty and of its usual type, objects with their own fields", () => {
    expect(shape(templateDraft(FIELDS))).toEqual([
      ["name", "String", ""],
      ["qty", "Int32", ""],
      ["active", "Boolean", ""],
      ["customer", [["city", "String", ""]]],
      // An array's items have nowhere to go until one is added.
      ["items", []],
      ["createdAt", "Date", ""],
    ]);
  });

  it("starts with one empty row when nothing is known", () => {
    expect(shape(templateDraft([{ path: "_id", types: ["ObjectId"] }]))).toEqual([["", "String", ""]]);
  });

  it("inserts only what was filled in", () => {
    const template = templateDraft(FIELDS);
    expect(value(withoutUntouched(template, template))).toEqual({ ok: true, value: {} });

    let edited = filled(template, "name", (entry) => ({ ...entry, draft: { ...entry.draft, text: "Ada" } }));
    edited = filled(edited, "customer", (entry) => {
      const inner = entry.draft.composite!;
      return {
        ...entry,
        draft: {
          ...entry.draft,
          composite: {
            ...inner,
            entries: inner.entries.map((child) => ({ ...child, draft: { ...child.draft, text: "Rome" } })),
          },
        },
      };
    });
    expect(value(withoutUntouched(edited, template))).toEqual({
      ok: true,
      value: { name: "Ada", customer: { city: "Rome" } },
    });
  });

  it("keeps a value chosen on purpose, even empty, and rows added by hand", () => {
    const template = templateDraft(FIELDS);
    // A field turned into Null on purpose is kept, as null.
    let edited = filled(template, "qty", (entry) => ({ ...entry, draft: { type: "Null", text: "" } }));
    edited = filled(edited, "active", (entry) => ({ ...entry, draft: { ...entry.draft, text: "false" } }));
    edited = {
      ...edited,
      entries: [...edited.entries, { ...newEntry({ type: "String", text: "x" }), name: "note" }, newEntry()],
    };

    expect(value(withoutUntouched(edited, template))).toEqual({
      ok: true,
      value: { qty: null, active: false, note: "x" },
    });
  });

  it("goes on from JSON as rows, nothing marked as changed", () => {
    const draft = draftOfDocument({ name: "Ada", tags: ["a"], address: { city: "Rome" } });
    expect(shape(draft)).toEqual([
      ["name", "String", "Ada"],
      ["tags", [["", "String", "a"]]],
      ["address", [["city", "String", "Rome"]]],
    ]);
    expect(JSON.stringify(draft)).not.toContain("original");
    expect(value(draft)).toEqual({ ok: true, value: { name: "Ada", tags: ["a"], address: { city: "Rome" } } });
  });
});
