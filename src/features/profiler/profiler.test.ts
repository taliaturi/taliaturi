import { describe, expect, it } from "vitest";
import type { ProfiledOperation } from "../../services/mongoApiService";
import { collectionOf, describeSettings, groupNotes, groupOperations, shapeOf, shapeText } from "./profiler";

const operation = (changes: Partial<ProfiledOperation>): ProfiledOperation => ({
  at: 0,
  op: "query",
  ns: "shop.orders",
  commandName: "find",
  millis: 100,
  planSummary: "COLLSCAN",
  docsExamined: 1000,
  keysExamined: 0,
  returned: 10,
  filter: null,
  sort: null,
  pipeline: null,
  command: null,
  appName: null,
  client: null,
  user: null,
  ...changes,
});

describe("profiler", () => {
  it("reduces a query to its shape", () => {
    expect(shapeText(shapeOf({ total: { $gt: { $numberInt: "5" } }, status: "paid" }))).toBe(
      "{ status: ?, total: { $gt: ? } }",
    );
    expect(shapeText(shapeOf({ _id: { $oid: "65a000000000000000000001" } }))).toBe("{ _id: ? }");
    expect(shapeText(shapeOf({ status: { $in: ["a", "b", "c"] } }))).toBe("{ status: { $in: ? } }");
    expect(shapeText(shapeOf({ $or: [{ a: 1 }, { b: 2 }] }))).toBe("{ $or: [{ a: ? }, { b: ? }] }");
  });

  it("groups the same query with other values", () => {
    const groups = groupOperations([
      operation({
        at: 3,
        filter: { _id: 1 },
        millis: 50,
        planSummary: "IXSCAN { _id: 1 }",
        docsExamined: 1,
        returned: 1,
      }),
      operation({ at: 2, filter: { status: "paid" }, millis: 300 }),
      operation({ at: 1, filter: { status: "new" }, millis: 200 }),
      operation({
        at: 0,
        filter: { _id: 2 },
        millis: 40,
        planSummary: "IXSCAN { _id: 1 }",
        docsExamined: 1,
        returned: 1,
      }),
      operation({ op: "insert", commandName: "insert", millis: 5 }),
    ]);

    expect(groups.map((group) => [group.kind, group.shape, group.count, group.totalMillis, group.maxMillis])).toEqual([
      ["find", "{ status: ? }", 2, 500, 300],
      ["find", "{ _id: ? }", 2, 90, 50],
      ["insert", null, 1, 5, 5],
    ]);
    expect(groups[0].latest.at).toBe(2);
    expect(groupNotes(groups[0])).toEqual([
      { text: "Reads every document of the collection: no index serves it", warning: true },
      { text: "Examines 100 documents for each one it returns", warning: true },
    ]);
    expect(groupNotes(groups[1])).toEqual([{ text: "Uses IXSCAN { _id: 1 }", warning: false }]);
  });

  it("keeps the sort in the shape", () => {
    const [group] = groupOperations([operation({ filter: { a: 1 }, sort: { b: -1 } })]);
    expect(group.shape).toBe("{ a: ? }  sort { b: -1 }");
  });

  it("names collections and settings", () => {
    expect(collectionOf("shop.audit.log")).toBe("audit.log");
    expect(describeSettings(1, 100)).toBe("Recording the operations slower than 100 ms.");
  });
});
