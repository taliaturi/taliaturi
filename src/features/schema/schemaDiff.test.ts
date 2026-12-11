import { describe, expect, it } from "vitest";
import type { CollectionDiff } from "../../services/mongoApiService";
import { changeOptions, describeIndex, differs, optionText, summarize } from "./schemaDiff";

const diff = (changes: Partial<CollectionDiff>): CollectionDiff => ({
  name: "orders",
  presence: "both",
  sourceType: "collection",
  targetType: "collection",
  options: [],
  indexes: [],
  ...changes,
});

const index = (name: string, status: CollectionDiff["indexes"][number]["status"]) => ({
  name,
  status,
  source: null,
  target: null,
  targetName: null,
});

describe("schema differences", () => {
  it("describes an index by its keys and options", () => {
    expect(describeIndex({ key: { email: { $numberInt: "1" }, at: -1 }, name: "x", unique: true, sparse: true })).toBe(
      "{ email: 1, at: -1 } unique, sparse",
    );
    expect(describeIndex({ key: { bio: "text" }, partialFilterExpression: { a: 1 } })).toBe('{ bio: "text" } partial');
  });

  it("offers what adds to the target first, and leaves rebuilding and dropping unchosen", () => {
    const options = changeOptions([
      diff({ name: "audit", presence: "sourceOnly", indexes: [index("at_1", "missing")] }),
      diff({ name: "legacy", presence: "targetOnly" }),
      diff({
        options: [
          { key: "validator", source: { a: 1 }, target: null, changeable: true },
          { key: "capped", source: true, target: null, changeable: false },
        ],
        indexes: [
          index("a", "same"),
          index("b", "missing"),
          index("c", "different"),
          index("d", "extra"),
          index("e", "renamed"),
        ],
      }),
      diff({
        name: "recent",
        sourceType: "view",
        targetType: "collection",
        options: [{ key: "viewOn", source: "x", target: null, changeable: true }],
      }),
    ]);

    expect(options.map((option) => [option.label, option.chosen, option.destructive])).toEqual([
      ["Create the collection audit with its index", true, false],
      ["Change validator of orders", true, false],
      ["Create the index b on orders", true, false],
      ["Rebuild the index c on orders as in the reference", false, true],
      ["Drop the index d from orders", false, true],
    ]);
    expect(options[1].change).toEqual({ kind: "updateOptions", collection: "orders", keys: ["validator"] });
  });

  it("counts collections by how they differ", () => {
    const diffs = [
      diff({ name: "a", presence: "sourceOnly" }),
      diff({ name: "b", presence: "targetOnly" }),
      diff({ name: "c", indexes: [index("x", "extra")] }),
      diff({ name: "d", indexes: [index("x", "renamed")] }),
    ];

    expect(summarize(diffs)).toEqual({ onlySource: 1, onlyTarget: 1, different: 1, same: 1 });
    expect(differs(diffs[3])).toBe(false);
  });

  it("writes option values in one line", () => {
    expect(optionText(null)).toBe("not set");
    expect(optionText("strict")).toBe("strict");
    expect(optionText({ a: 1 })).toBe('{"a":1}');
  });
});
