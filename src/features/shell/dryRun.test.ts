import { describe, expect, it } from "vitest";
import type { WritePreview } from "../../services/mongoApiService";
import { changesOf, destructive, summary } from "./dryRun";

const preview = (changes: Partial<WritePreview>): WritePreview => ({
  action: "update",
  count: 1204,
  total: 5000,
  upsert: false,
  samples: [],
  unknownAfter: null,
  ...changes,
});

describe("a dry run", () => {
  it("says in a sentence what the statement would do", () => {
    expect(summary(preview({}))).toBe(
      "Would change 1,204 of 5,000 documents.",
    );
    expect(summary(preview({ count: 0 }))).toBe("No document matches: nothing would change.");
    expect(summary(preview({ count: 0, upsert: true }))).toBe("No document matches: one would be inserted.");
    expect(summary(preview({ action: "delete", count: 1 }))).toBe(
      "Would delete 1 of 5,000 documents.",
    );
    expect(summary(preview({ action: "insert", count: 2, total: 0 }))).toBe("Would insert 2 documents.");
    expect(summary(preview({ action: "dropDatabase", count: 3, total: 3 }))).toBe(
      "Would drop the database, with its 3 collections.",
    );
  });

  it("lists the fields each document would change, none for one already as it would be", () => {
    const shown = preview({
      samples: [
        { before: { _id: 1, status: "new", total: 1 }, after: { _id: 1, status: "paid", total: 1 } },
        { before: { _id: 2, status: "paid" }, after: { _id: 2, status: "paid" } },
        { before: { _id: 3 }, after: null },
      ],
    });
    expect(changesOf(shown)).toEqual([
      { id: 1, paths: ["status"] },
      { id: 2, paths: [] },
      { id: 3, paths: [] },
    ]);
  });

  it("tells deleting from changing", () => {
    expect(destructive(preview({ action: "delete" }))).toBe(true);
    expect(destructive(preview({}))).toBe(false);
  });
});
