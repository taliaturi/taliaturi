import { describe, expect, it } from "vitest";
import { diffDocuments, differencesOnly, summarize } from "./diff";

const statuses = (rows: ReturnType<typeof diffDocuments>) => rows.map((row) => `${row.path}:${row.status}`);

describe("diffDocuments", () => {
  it("finds no difference between equal documents, whatever their field order", () => {
    const rows = diffDocuments({ a: 1, b: { c: "x", d: 2 } }, { b: { d: 2, c: "x" }, a: 1 });
    expect(rows.every((row) => row.status === "same")).toBe(true);
    expect(summarize(rows)).toEqual({ changed: 0, onlyLeft: 0, onlyRight: 0 });
  });

  it("marks changed values, and fields found on one side only", () => {
    const rows = diffDocuments({ a: 1, b: "x", gone: true }, { a: 1, b: "y", added: null });
    expect(statuses(rows)).toEqual(["a:same", "b:changed", "gone:left", "added:right"]);
    expect(summarize(rows)).toEqual({ changed: 1, onlyLeft: 1, onlyRight: 1 });
  });

  it("tells values of different types apart", () => {
    const rows = diffDocuments({ n: { $numberInt: "1" }, m: 1 }, { n: { $numberLong: "1" }, m: 2 });
    expect(statuses(rows)).toEqual(["n:changed", "m:changed"]);
    expect(rows.map((row) => row.typeChanged ?? false)).toEqual([true, false]);
  });

  it("compares nested objects and arrays field by field", () => {
    const rows = diffDocuments(
      { address: { city: "Rome", zip: "001" }, tags: ["a", "b"] },
      { address: { city: "Milan", zip: "001" }, tags: ["a", "b", "c"] },
    );
    expect(statuses(rows)).toEqual([
      "address:changed",
      "address.city:changed",
      "address.zip:same",
      "tags:changed",
      "tags.0:same",
      "tags.1:same",
      "tags.2:right",
    ]);
    expect(rows.find((row) => row.path === "address.city")).toMatchObject({ key: "city", depth: 1, container: false });
    expect(summarize(rows)).toEqual({ changed: 1, onlyLeft: 0, onlyRight: 1 });
  });

  it("treats Extended JSON values as single values, not objects", () => {
    const rows = diffDocuments(
      { id: { $oid: "507f1f77bcf86cd799439011" } },
      { id: { $oid: "507f1f77bcf86cd799439012" } },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "changed", container: false });
  });

  it("shows a field that is an object on one side and a value on the other as changed", () => {
    const rows = diffDocuments({ a: { b: 1 } }, { a: 1 });
    expect(rows).toEqual([
      {
        path: "a",
        key: "a",
        depth: 0,
        status: "changed",
        left: { b: 1 },
        right: 1,
        container: false,
        typeChanged: true,
      },
    ]);
  });

  it("keeps only the differences and the objects leading to them", () => {
    const rows = diffDocuments({ a: 1, o: { x: 1, y: 2 } }, { a: 1, o: { x: 1, y: 3 } });
    expect(statuses(differencesOnly(rows))).toEqual(["o:changed", "o.y:changed"]);
  });
});
