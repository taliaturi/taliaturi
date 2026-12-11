import { describe, expect, it } from "vitest";
import { cappedLimits, collectionNameProblem } from "./collectionName";

describe("collectionNameProblem", () => {
  it("accepts a new, well-formed name", () => {
    expect(collectionNameProblem("orders", ["customers"])).toBeNull();
    expect(collectionNameProblem("audit.log", [])).toBeNull();
    expect(collectionNameProblem("  orders  ", [])).toBeNull();
  });

  it("refuses names the server would reject", () => {
    expect(collectionNameProblem("", [])).toMatch(/Enter a collection name/);
    expect(collectionNameProblem("   ", [])).toMatch(/Enter a collection name/);
    expect(collectionNameProblem("a$b", [])).toMatch(/can't contain/);
    expect(collectionNameProblem("system.users", [])).toMatch(/reserved/);
  });

  it("refuses a name already in use, exactly as written", () => {
    expect(collectionNameProblem("orders", ["orders"])).toMatch(/already exists/);
    expect(collectionNameProblem("Orders", ["orders"])).toBeNull();
  });
});

describe("cappedLimits", () => {
  it("converts megabytes to bytes and keeps the document limit optional", () => {
    expect(cappedLimits("100", "")).toEqual({ ok: true, value: { sizeBytes: 104857600, maxDocuments: null } });
    expect(cappedLimits(" 1 ", " 5000 ")).toEqual({ ok: true, value: { sizeBytes: 1048576, maxDocuments: 5000 } });
  });

  it("accepts fractions of a megabyte, with a point or a comma", () => {
    expect(cappedLimits("0.5", "")).toEqual({ ok: true, value: { sizeBytes: 524288, maxDocuments: null } });
    expect(cappedLimits("0,5", "")).toEqual({ ok: true, value: { sizeBytes: 524288, maxDocuments: null } });
  });

  it("refuses a missing, zero or non-numeric size", () => {
    for (const size of ["", "0", "-1", "big"]) {
      expect(cappedLimits(size, "").ok).toBe(false);
    }
  });

  it("refuses a document limit that is not a positive whole number", () => {
    for (const max of ["0", "1.5", "-3", "many"]) {
      expect(cappedLimits("10", max).ok).toBe(false);
    }
  });
});
