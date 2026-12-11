import { describe, expect, it } from "vitest";
import { describeProgress, fieldList, plural } from "./sync";

describe("synchronisation", () => {
  it("reads lists of fields", () => {
    expect(fieldList(" sku, shop.id ,, sku ")).toEqual(["sku", "shop.id"]);
    expect(fieldList("")).toEqual([]);
  });

  it("says what is going on", () => {
    expect(describeProgress(null, false)).toBe("Starting…");
    expect(describeProgress({ phase: "target", done: 1000, total: 5000 }, false)).toBe(
      "Reading the target… 1,000 of 5,000",
    );
    expect(describeProgress({ phase: "source", done: 0, total: 0 }, true)).toBe("Comparing and writing…");
    expect(describeProgress({ phase: "delete", done: 2, total: 3 }, true)).toBe(
      "Deleting what only the target has… 2 of 3",
    );
  });

  it("counts in words", () => {
    expect(plural(1, "document")).toBe("1 document");
    expect(plural(2, "different document")).toBe("2 different documents");
  });
});
