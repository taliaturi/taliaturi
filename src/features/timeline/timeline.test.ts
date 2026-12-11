import { describe, expect, it } from "vitest";
import type { Change } from "../../services/mongoApiService";
import { changedPaths, eventsOf, rebuild, restorable, type DocumentHistory } from "./timeline";

const change = (id: string, at: number, changes: Partial<Change>): Change => ({
  id,
  at,
  connectionId: "c1",
  database: "shop",
  collection: "orders",
  documentId: 1,
  kind: "setValue",
  path: "status",
  before: "new",
  after: "paid",
  undoneAt: null,
  ...changes,
});

const history = (changes: Change[], extra: Partial<DocumentHistory> = {}): DocumentHistory => ({
  changes,
  reversals: [],
  observed: [],
  ...extra,
});

const documents = (timeline: ReturnType<typeof rebuild>) => timeline.states.map((state) => state?.document);

describe("a document's past", () => {
  it("is worked out back from now through the changes made here", () => {
    const events = eventsOf(
      history([
        change("a", 10, {}),
        change("b", 20, { kind: "addField", path: "paidAt", before: null, after: "today" }),
        change("c", 30, { kind: "renameField", path: "note", to: "comment", after: "fragile" }),
      ]),
    );
    const now = { _id: 1, status: "paid", paidAt: "today", comment: "fragile" };
    const timeline = rebuild(events, now);

    expect(documents(timeline)).toEqual([
      { _id: 1, status: "new", note: "fragile" },
      { _id: 1, status: "paid", note: "fragile" },
      { _id: 1, status: "paid", paidAt: "today", note: "fragile" },
      now,
    ]);
    expect(timeline.states.every((state) => state?.exact)).toBe(true);
    expect(timeline.gaps).toEqual([false, false, false]);
  });

  it("goes through undos and redos as the changes they are", () => {
    const events = eventsOf(
      history([change("a", 10, {})], {
        reversals: [
          { changeId: "a", at: 20, redo: false },
          { changeId: "a", at: 30, redo: true },
        ],
      }),
    );
    expect(events.map((event) => event.origin)).toEqual(["here", "undo", "redo"]);
    expect(documents(rebuild(events, { _id: 1, status: "paid" })).map((document) => document?.status)).toEqual([
      "new",
      "paid",
      "new",
      "paid",
    ]);
  });

  it("knows a deleted document and the time before it was inserted", () => {
    const inserted = { _id: 1, status: "new" };
    const events = eventsOf(
      history([
        change("a", 10, { kind: "insertDocument", path: null, before: null, after: inserted }),
        change("b", 20, { kind: "deleteDocument", path: null, before: inserted, after: null }),
      ]),
    );
    expect(documents(rebuild(events, null))).toEqual([null, inserted, null]);
  });

  it("marks where something out of sight changed it, and what it can't be sure of", () => {
    // Set to paid here, then someone else changed the city while nobody watched.
    const events = eventsOf(history([change("a", 10, {})]));
    const timeline = rebuild(events, { _id: 1, status: "shipped", city: "Rome" });

    expect(timeline.gaps).toEqual([true]);
    expect(timeline.states[0]).toEqual({ document: { _id: 1, status: "new", city: "Rome" }, exact: false });
  });

  it("uses what other applications were seen doing, whole documents included", () => {
    const events = eventsOf(
      history([change("a", 10, {})], {
        observed: [
          // Taliaturi's own change, seen coming back: not counted twice.
          {
            at: 11,
            operation: "update",
            fullDocument: { _id: 1, status: "paid" },
            updatedFields: { status: "paid" },
            removedFields: [],
          },
          {
            at: 60_000,
            operation: "update",
            fullDocument: { _id: 1, status: "shipped" },
            updatedFields: { status: "shipped" },
            removedFields: [],
          },
        ],
      }),
    );
    expect(events.map((event) => event.origin)).toEqual(["here", "elsewhere"]);

    const timeline = rebuild(events, { _id: 1, status: "shipped" });
    expect(documents(timeline).map((document) => document?.status)).toEqual(["new", "paid", "shipped"]);
    expect(timeline.gaps).toEqual([false, false]);
  });

  it("says which fields an update seen elsewhere replaced without anything telling their value", () => {
    const events = eventsOf(
      history([], {
        observed: [
          {
            at: 5,
            operation: "update",
            fullDocument: { _id: 1, age: 21 },
            updatedFields: { age: 21 },
            removedFields: [],
          },
        ],
      }),
    );
    expect(rebuild(events, { _id: 1, age: 21 }).states[0]).toEqual({
      document: { _id: 1 },
      exact: false,
      unknown: ["age"],
    });
  });

  it("leaves unknown what nothing tells", () => {
    // Seen deleted by another application: what it was before isn't known from that alone.
    const events = eventsOf(
      history([], {
        observed: [{ at: 5, operation: "delete", fullDocument: null, updatedFields: null, removedFields: [] }],
      }),
    );
    expect(rebuild(events, null).states).toEqual([undefined, { document: null, exact: true }]);
  });

  it("finds a change deep in arrays and nested documents", () => {
    const events = eventsOf(history([change("a", 10, { path: "items.1.qty", before: 1, after: 3 })]));
    const timeline = rebuild(events, { _id: 1, items: [{ qty: 5 }, { qty: 3 }] });
    expect(timeline.states[0]?.document).toEqual({ _id: 1, items: [{ qty: 5 }, { qty: 1 }] });
  });
});

describe("putting a moment back", () => {
  it("keeps the value of now for the fields whose value then isn't known", () => {
    const then = { document: { _id: 1, status: "active" }, exact: false, unknown: ["age"] };
    expect(restorable(then, { _id: 1, status: "inactive", age: 20 })).toEqual({ _id: 1, status: "active", age: 20 });
    expect(restorable({ document: null, exact: true }, { _id: 1 })).toBeNull();
  });
});

describe("the fields that differ", () => {
  it("are listed by their path", () => {
    expect(changedPaths({ _id: 1, a: 1, b: { c: 2, d: 3 } }, { _id: 1, a: 2, b: { c: 2 }, e: 4 })).toEqual([
      "a",
      "b.d",
      "e",
    ]);
    expect(changedPaths(null, { _id: 1 })).toEqual(["(whole document)"]);
    expect(changedPaths({ age: { $numberInt: "20" } }, { age: { $numberInt: "30" } })).toEqual(["age"]);
  });
});
