import { describe, expect, it } from "vitest";
import type { FieldSchema } from "../../services/mongoApiService";
import { fieldNotes, hasChildren, leafName, presence, visibleFields } from "./schemaFields";

const field = (path: string, changes: Partial<FieldSchema> = {}): FieldSchema => ({
  path,
  depth: path.split(".").length - 1,
  documents: 10,
  types: [["string", 10]],
  elementTypes: [],
  shortest: null,
  longest: null,
  averageLength: null,
  min: null,
  max: null,
  examples: [],
  ...changes,
});

describe("schema fields", () => {
  const fields = [
    field("_id"),
    field("address"),
    field("address.city"),
    field("address.geo"),
    field("address.geo.lat"),
    field("addressBook"),
  ];

  it("folds the fields inside a collapsed one", () => {
    expect(visibleFields(fields, new Set(["address"])).map((entry) => entry.path)).toEqual([
      "_id",
      "address",
      "addressBook",
    ]);
    expect(visibleFields(fields, new Set(["address.geo"])).map((entry) => entry.path)).toEqual([
      "_id",
      "address",
      "address.city",
      "address.geo",
      "addressBook",
    ]);
    expect(hasChildren(fields, "address")).toBe(true);
    expect(hasChildren(fields, "addressBook")).toBe(false);
    expect(leafName("address.geo.lat")).toBe("lat");
  });

  it("notes mixed types, missing fields and array lengths", () => {
    expect(
      fieldNotes(
        field("age", {
          documents: 8,
          types: [
            ["int", 6],
            ["string", 2],
          ],
        }),
        10,
      ),
    ).toEqual([
      { text: "Mixed types: Int32, String", warning: true },
      { text: "Missing in 2 of 10 documents", warning: false },
    ]);
    expect(
      fieldNotes(
        field("n", {
          types: [
            ["int", 5],
            ["long", 5],
          ],
        }),
        10,
      ),
    ).toEqual([]);
    expect(
      fieldNotes(field("tags", { types: [["array", 10]], shortest: 0, longest: 4, averageLength: 1.25 }), 10),
    ).toEqual([{ text: "Arrays of 0 to 4 elements, 1.3 on average", warning: false }]);
    expect(
      fieldNotes(field("pair", { types: [["array", 10]], shortest: 2, longest: 2, averageLength: 2 }), 10)[0].text,
    ).toBe("Arrays of 2 elements");
  });

  it("shows presence without rounding a part up to all", () => {
    expect(presence(10, 10)).toBe("100%");
    expect(presence(999, 1000)).toBe("99%");
    expect(presence(1, 1000)).toBe("<1%");
    expect(presence(0, 0)).toBe("0%");
  });
});
