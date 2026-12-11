import { describe, expect, it } from "vitest";
import { parseDraft } from "./composite";
import { changedFields, conflicts, documentDraft, insertInDocument, rebase } from "./documentEdit";

const original = { _id: 1, name: "Ada", age: 36, city: "Rome" };

describe("documentDraft", () => {
  it("edits the fields but the _id, and reads back unchanged", () => {
    const draft = documentDraft(original);
    expect(draft.entries.map((entry) => entry.name)).toEqual(["name", "age", "city"]);
    expect(parseDraft({ type: "JSON", text: "", composite: draft })).toMatchObject({ ok: true });
  });
});

describe("changedFields and conflicts", () => {
  const edited = { _id: 1, fullName: "Ada", age: 37, city: "Rome" };

  it("lists renamed, changed and removed fields", () => {
    expect(changedFields(original, edited).sort()).toEqual(["age", "fullName", "name"]);
  });

  it("reports only the changed fields that were changed elsewhere too", () => {
    const current = { _id: 1, name: "Ada", age: 40, city: "Milan" };
    expect(conflicts(original, edited, current)).toEqual([{ field: "age", read: 36, now: 40, mine: 37 }]);
  });
});

describe("rebase", () => {
  it("keeps the changes made elsewhere to fields the edit didn't touch", () => {
    const edited = { _id: 1, fullName: "Ada", age: 37, city: "Rome" };
    const current = { _id: 1, name: "Ada", age: 40, city: "Milan", extra: true };

    expect(rebase(original, edited, current)).toEqual({ _id: 1, fullName: "Ada", age: 37, city: "Milan", extra: true });
    expect(Object.keys(rebase(original, edited, current))).toEqual(["_id", "fullName", "age", "city", "extra"]);
  });

  it("leaves out an untouched field removed elsewhere", () => {
    const edited = { _id: 1, name: "Ada", age: 37, city: "Rome" };
    expect(rebase(original, edited, { _id: 1, name: "Ada", age: 36 })).toEqual({ _id: 1, name: "Ada", age: 37 });
  });
});

describe("insertInDocument", () => {
  const nested = {
    _id: "x",
    name: "Ada",
    address: { city: "Rome", zip: "00100" },
    tags: ["a", { k: "b" }],
  };
  const names = (composite: ReturnType<typeof documentDraft>) => composite.entries.map((entry) => entry.name);

  it("puts an empty field right before or after the one pointed at", () => {
    const draft = documentDraft(nested);
    expect(names(insertInDocument(draft, "name", "after")!.composite)).toEqual(["name", "", "address", "tags"]);
    expect(names(insertInDocument(draft, "name", "before")!.composite)).toEqual(["", "name", "address", "tags"]);
  });

  it("reaches into objects and arrays, by name and by position", () => {
    const draft = documentDraft(nested);
    const inObject = insertInDocument(draft, "address.zip", "before")!;
    const address = inObject.composite.entries[1].draft.composite!;
    expect(address.entries.map((entry) => entry.name)).toEqual(["city", "", "zip"]);
    expect(address.entries[1].id).toBe(inObject.id);

    const inArray = insertInDocument(draft, "tags.1.k", "after")!;
    const item = inArray.composite.entries[2].draft.composite!.entries[1].draft.composite!;
    expect(item.entries.map((entry) => entry.name)).toEqual(["k", ""]);
    expect(insertInDocument(draft, "tags.0", "after")!.composite.entries[2].draft.composite!.entries).toHaveLength(3);
  });

  it("puts a field after the _id first, never before it, and nothing beside a missing one", () => {
    const draft = documentDraft(nested);
    expect(names(insertInDocument(draft, "_id", "after")!.composite)).toEqual(["", "name", "address", "tags"]);
    expect(insertInDocument(draft, "_id", "before")).toBeNull();
    expect(insertInDocument(draft, "missing", "after")).toBeNull();
    expect(insertInDocument(draft, "name.inner", "after")).toBeNull();
  });
});
