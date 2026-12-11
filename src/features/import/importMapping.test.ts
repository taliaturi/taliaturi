import { describe, expect, it } from "vitest";
import type { FieldMapping, FileInfo } from "../../services/mongoApiService";
import { initialMapping, mappingProblem, targetNames } from "./importMapping";

const info = (format: FileInfo["format"]): FileInfo => ({
  format,
  delimiter: ",",
  fields: [
    { name: "id", samples: ["1"], types: ["String"], count: 3 },
    { name: "name", samples: ["Ada"], types: ["String"], count: 3 },
  ],
  records: 3,
  size: 100,
});

const field = (source: string, target: string, include = true): FieldMapping => ({
  source,
  target,
  include,
  kind: "keep",
});

describe("import mapping", () => {
  it("starts with every field under its own name", () => {
    expect(initialMapping(info("csv"))).toEqual([
      { source: "id", target: "id", include: true, kind: "auto" },
      { source: "name", target: "name", include: true, kind: "auto" },
    ]);
    expect(initialMapping(info("json"))[0].kind).toBe("keep");
  });

  it("refuses mappings that can't make documents", () => {
    expect(mappingProblem([field("a", "x"), field("b", "y")])).toBeNull();
    expect(mappingProblem([field("a", "x", false)])).toBe("Choose at least one field to import");
    expect(mappingProblem([field("a", "x"), field("b", "x")])).toBe("Two fields go to x");
    expect(mappingProblem([field("a", "x"), field("b", " ")])).toBeNull();
    expect(mappingProblem([field("a", "address"), field("b", "address.city")])).toBe(
      "address can't hold a value and fields at once",
    );
    expect(mappingProblem([field("a", "$set")])).toBe('"$set" can\'t be a field name');
    expect(mappingProblem([field("a", "a..b")])).toBe('"a..b" can\'t be a field name');
  });

  it("lists the names documents will have", () => {
    expect(targetNames([field("id", "_id"), field("x", "", true), field("y", "y", false)])).toEqual(["_id", "x"]);
  });
});
