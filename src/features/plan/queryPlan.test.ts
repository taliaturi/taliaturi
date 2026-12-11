import { describe, expect, it } from "vitest";
import type { QueryPlan } from "../../services/mongoApiService";
import { alreadyServed, describePlan, keysText, needsBetterIndex, planBadge, proposeIndex } from "./queryPlan";

const plan = (changes: Partial<QueryPlan>): QueryPlan => ({
  stages: [],
  indexes: [],
  collectionScan: false,
  inMemorySort: false,
  byId: false,
  measured: null,
  ...changes,
});

const keysOf = (proposal: ReturnType<typeof proposeIndex>) =>
  proposal?.kind === "index" ? keysText(proposal.keys) : proposal;

describe("index proposals", () => {
  it("puts equality first, then the sort, then ranges", () => {
    const proposal = proposeIndex(
      JSON.stringify({ total: { $gt: 100 }, status: "paid", customer: { $eq: { $oid: "65a000000000000000000001" } } }),
      JSON.stringify({ createdAt: -1 }),
    );

    expect(keysOf(proposal)).toBe("{ status: 1, customer: 1, createdAt: -1, total: 1 }");
  });

  it("reads conditions inside $and and treats dates and regexes as values or ranges", () => {
    const proposal = proposeIndex(
      JSON.stringify({
        $and: [{ createdAt: { $gte: { $date: { $numberLong: "0" } } } }, { name: { $regex: "^a" } }],
        kind: { $date: { $numberLong: "5" } },
      }),
      "",
    );

    expect(keysOf(proposal)).toBe("{ kind: 1, createdAt: 1, name: 1 }");
  });

  it("counts $in as equality, unless the results are sorted", () => {
    expect(keysOf(proposeIndex(JSON.stringify({ tag: { $in: ["a", "b"] } }), ""))).toBe("{ tag: 1 }");
    expect(keysOf(proposeIndex(JSON.stringify({ tag: { $in: ["a"] }, kind: 1 }), JSON.stringify({ at: 1 })))).toBe(
      "{ kind: 1, at: 1, tag: 1 }",
    );
  });

  it("proposes nothing where one index can't help", () => {
    expect(proposeIndex(JSON.stringify({ $or: [{ a: 1 }, { b: 2 }] }), "")).toMatchObject({ kind: "none" });
    expect(proposeIndex(JSON.stringify({ $expr: { $gt: ["$a", "$b"] } }), "")).toMatchObject({ kind: "none" });
    expect(proposeIndex(JSON.stringify({ _id: 5 }), "")).toMatchObject({ kind: "none" });
    expect(proposeIndex("", "")).toBeNull();
    expect(proposeIndex("{ broken", "")).toBeNull();
  });

  it("proposes an index for a sort alone", () => {
    expect(keysOf(proposeIndex("", JSON.stringify({ name: 1, age: -1 })))).toBe("{ name: 1, age: -1 }");
  });

  it("knows when an index already has the proposed keys first", () => {
    const used = plan({
      indexes: [{ name: "s", keys: { status: { $numberInt: "1" }, at: { $numberInt: "-1" }, x: 1 } }],
    });

    expect(
      alreadyServed(
        [
          { field: "status", kind: "asc" },
          { field: "at", kind: "desc" },
        ],
        used,
      ),
    ).toBe(true);
    expect(
      alreadyServed(
        [
          { field: "status", kind: "desc" },
          { field: "at", kind: "asc" },
        ],
        used,
      ),
    ).toBe(true);
    expect(
      alreadyServed(
        [
          { field: "status", kind: "asc" },
          { field: "at", kind: "asc" },
        ],
        used,
      ),
    ).toBe(false);
    expect(alreadyServed([{ field: "at", kind: "desc" }], used)).toBe(false);
    expect(alreadyServed([{ field: "a", kind: "asc" }], plan({ indexes: [{ name: "_id_", keys: null }] }))).toBe(false);
  });
});

describe("plan descriptions", () => {
  it("says in a few words what the plan does", () => {
    expect(planBadge(plan({ collectionScan: true }))).toEqual({ tone: "warning", text: "No index" });
    expect(planBadge(plan({ indexes: [{ name: "status_1", keys: null }], inMemorySort: true }))).toEqual({
      tone: "warning",
      text: "Index status_1, sorted in memory",
    });
    expect(planBadge(plan({ byId: true, indexes: [{ name: "_id_", keys: null }] }))).toEqual({
      tone: "good",
      text: "Found by _id",
    });
  });

  it("explains a scan, a sort and what was read", () => {
    const lines = describePlan(
      plan({
        collectionScan: true,
        inMemorySort: true,
        measured: { returned: 20, keysExamined: 0, documentsExamined: 50000, millis: 80 },
      }),
      true,
    );

    expect(lines[0]).toMatch(/^No index serves this filter/);
    expect(lines[1]).toMatch(/sorts the documents in memory/);
    expect(lines[2]).toBe(
      "For this page it read 0 index keys and 50,000 documents to return 20 documents, in 80 milliseconds.",
    );
  });

  it("asks for a better index when the query reads far more than it returns", () => {
    const wasteful = plan({
      indexes: [{ name: "a_1", keys: null }],
      measured: { returned: 5, keysExamined: 9000, documentsExamined: 9000, millis: 20 },
    });

    expect(needsBetterIndex(wasteful)).toBe(true);
    expect(describePlan(wasteful, true).slice(-1)[0]).toMatch(/an index closer to the filter/);
    expect(needsBetterIndex(plan({ indexes: [{ name: "a_1", keys: null }] }))).toBe(false);
  });
});
