import { describe, expect, it } from "vitest";
import { countByOperation, describeUpdate, ends, keyText, withChange, type Change } from "./changes";

const change = (changes: Partial<Change>): Change => ({
  watchId: "w",
  operation: "update",
  at: 0,
  documentKey: { _id: { $oid: "65a000000000000000000001" } },
  fullDocument: null,
  updatedFields: null,
  removedFields: [],
  ...changes,
});

describe("changes", () => {
  it("name the document changed", () => {
    expect(keyText(change({}))).toBe('ObjectId("65a000000000000000000001")');
    expect(keyText(change({ documentKey: { _id: 5, region: "eu" } }))).toBe('5 ({ region: "eu" })');
    expect(keyText(change({ documentKey: null }))).toBe("");
  });

  it("describe what an update did", () => {
    expect(
      describeUpdate(
        change({ updatedFields: { status: "paid", "items.0.qty": { $numberInt: "2" } }, removedFields: ["draft"] }),
      ),
    ).toEqual(['status: "paid"', "items.0.qty: 2", "draft removed"]);
  });

  it("keep the newest, and count them", () => {
    let list: Change[] = [];
    for (let index = 0; index < 5; index += 1)
      list = withChange(list, change({ at: index, operation: index % 2 ? "insert" : "update" }), 3);
    expect(list.map((entry) => entry.at)).toEqual([4, 3, 2]);
    expect(countByOperation(list)).toEqual({ update: 2, insert: 1 });
    expect(ends(change({ operation: "drop" }))).toBe(true);
    expect(ends(change({ operation: "insert" }))).toBe(false);
  });
});
