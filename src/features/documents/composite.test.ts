import { describe, expect, it } from "vitest";
import {
  changeCount,
  compositeToText,
  draftFromValue,
  entryStatus,
  insertAfter,
  removedEntries,
  restoreEntry,
  revertEntry,
  newComposite,
  newEntry,
  parseDraft,
  textToComposite,
  type CompositeEntry,
  type TypedDraft,
} from "./composite";

const field = (name: string, draft: TypedDraft): CompositeEntry => ({ ...newEntry(draft), name });
const object = (...entries: CompositeEntry[]): TypedDraft => ({
  type: "JSON",
  text: "",
  composite: { kind: "object", entries },
});
const array = (...drafts: TypedDraft[]): TypedDraft => ({
  type: "JSON",
  text: "",
  composite: { kind: "array", entries: drafts.map((draft) => newEntry(draft)) },
});

describe("parseDraft of fields", () => {
  it("builds nested objects and arrays with typed values", () => {
    const draft = object(
      field("city", { type: "String", text: "Rome" }),
      field("zip", { type: "Int32", text: "100" }),
      field("tags", array({ type: "String", text: "a" }, { type: "Boolean", text: "" })),
      field("geo", object(field("lat", { type: "Double", text: "41.9" }))),
    );

    expect(parseDraft(draft)).toEqual({
      ok: true,
      value: {
        city: "Rome",
        zip: { $numberInt: "100" },
        tags: ["a", true],
        geo: { lat: { $numberDouble: "41.9" } },
      },
    });
  });

  it("allows empty objects and arrays", () => {
    expect(parseDraft(object())).toEqual({ ok: true, value: {} });
    expect(parseDraft(array())).toEqual({ ok: true, value: [] });
  });

  it("says where a value is wrong", () => {
    const draft = object(field("geo", object(field("lat", { type: "Int32", text: "x" }))));
    const parsed = parseDraft(draft);

    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.error).toMatch(/^geo\.lat: Int32 takes a whole number/);
    expect(parseDraft(array({ type: "Int32", text: "1" }, { type: "Int32", text: "y" }))).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^1: /),
    });
  });

  it("refuses missing, repeated and invalid names", () => {
    expect(parseDraft(newComposite("object"))).toEqual({ ok: false, error: "Field 1 needs a name" });
    expect(
      parseDraft(object(field("a", { type: "Null", text: "" }), field(" a ", { type: "Null", text: "" }))),
    ).toEqual({
      ok: false,
      error: '"a" appears twice',
    });
    expect(parseDraft(object(field("$set", { type: "Null", text: "" }))).ok).toBe(false);
    expect(parseDraft(object(field("a.b", { type: "Null", text: "" }))).ok).toBe(false);
    expect(parseDraft(object(field("x", object(field("", { type: "Null", text: "" })))))).toEqual({
      ok: false,
      error: "x, field 1 needs a name",
    });
  });
});

describe("draftFromValue", () => {
  it("round-trips a document's object through fields", () => {
    const value = {
      name: "Ada",
      age: { $numberInt: "36" },
      when: { $date: { $numberLong: "1700000000000" } },
      tags: ["x", { $oid: "64b7f0c2a1b2c3d4e5f60718" }],
      empty: {},
      nothing: null,
    };
    const draft = draftFromValue(value);

    expect(draft?.composite?.kind).toBe("object");
    expect(draft?.composite?.entries.map((entry) => entry.name)).toEqual(Object.keys(value));
    expect(parseDraft(draft!)).toMatchObject({ ok: true });
  });

  it("keeps what fields can't edit as it is, and multi-line text as text", () => {
    const binary = { $binary: { base64: "AAEC", subType: "00" } };
    const draft = draftFromValue({ a: "x", file: binary, note: "two\nlines" });

    expect(draft.composite?.entries[1].draft.kept).toEqual(binary);
    expect(draft.composite?.entries[2].draft).toMatchObject({ type: "String", text: "two\nlines" });
    expect(parseDraft(draft)).toEqual({ ok: true, value: { a: "x", file: binary, note: "two\nlines" } });
  });
});

describe("changes against the original", () => {
  const original = { name: "Ada", age: { $numberInt: "36" }, tags: ["a", "b"] };

  it("marks changed, renamed and added rows, and lists removed ones", () => {
    const composite = draftFromValue(original).composite!;
    const [name, age] = composite.entries;
    const edited = {
      ...composite,
      entries: [
        { ...name, name: "fullName" },
        { ...age, draft: { type: "Int32" as const, text: "37" } },
        field("city", { type: "String", text: "Rome" }),
      ],
    };

    expect(edited.entries.map((entry) => entryStatus(edited, entry))).toEqual(["changed", "changed", "added"]);
    expect(removedEntries(edited)).toEqual([{ origin: "tags", value: ["a", "b"] }]);
    expect(changeCount(edited)).toBe(4);
  });

  it("reverts a row and brings a removed one back in its place", () => {
    const composite = draftFromValue(original).composite!;
    const [name, , tags] = composite.entries;
    const edited = { ...composite, entries: [{ ...name, name: "fullName" }, tags] };

    const reverted = revertEntry(edited, name.id);
    expect(reverted.entries[0].name).toBe("name");
    const restored = restoreEntry(reverted, "age");
    expect(restored.entries.map((entry) => entry.name)).toEqual(["name", "age", "tags"]);
    expect(changeCount(restored)).toBe(0);
  });

  it("counts the changes inside nested objects and arrays", () => {
    const composite = draftFromValue(original).composite!;
    const tags = composite.entries[2];
    const inner = tags.draft.composite!;
    const edited = {
      ...composite,
      entries: [
        composite.entries[0],
        composite.entries[1],
        { ...tags, draft: { ...tags.draft, composite: { ...inner, entries: [inner.entries[0]] } } },
      ],
    };

    expect(entryStatus(edited, edited.entries[2])).toBe("same");
    expect(changeCount(edited)).toBe(1);
  });

  it("adds a row right after another", () => {
    const composite = draftFromValue(original).composite!;
    const result = insertAfter(composite, composite.entries[0].id);
    expect(result.composite.entries[1].id).toBe(result.id);
    expect(result.composite.entries).toHaveLength(4);
  });
});

describe("switching between fields and JSON", () => {
  it("writes the fields as JSON, and reads them back", () => {
    const draft = object(field("a", { type: "Int32", text: "1" }));
    const text = compositeToText(draft);

    expect(text).toEqual({ type: "JSON", text: '{\n  "a": {\n    "$numberInt": "1"\n  }\n}' });
    const back = textToComposite(text!);
    expect(back.ok && parseDraft(back.draft)).toEqual({ ok: true, value: { a: { $numberInt: "1" } } });
  });

  it("switches untouched fields to empty JSON and refuses incomplete ones", () => {
    expect(compositeToText(newComposite("array"))).toEqual({ type: "JSON", text: "[]" });
    expect(compositeToText(object(field("", { type: "Int32", text: "4" })))).toBeNull();
  });

  it("explains JSON that can't become fields, and keeps what JSON can't hold either", () => {
    expect(textToComposite({ type: "JSON", text: "{ a: 1 }" }).ok).toBe(false);
    const binary = textToComposite({ type: "JSON", text: '{"b": {"$binary": {"base64": "", "subType": "00"}}}' });
    expect(binary.ok && binary.draft.composite?.entries[0].draft.kept).toEqual({
      $binary: { base64: "", subType: "00" },
    });
  });

  it("still shows what changed after a trip through JSON", () => {
    const draft = draftFromValue({ a: "x", b: "y" });
    const text = compositeToText(draft)!;
    const back = textToComposite({ ...text, text: '{"a": "x", "b": "z"}' });

    expect(back.ok && back.draft.composite && changeCount(back.draft.composite)).toBe(1);
  });
});
