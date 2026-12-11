import { describe, expect, it } from "vitest";
import type { ServerOperation } from "../../services/mongoApiService";
import { describeOperation, formatSeconds, operationNotes, operationSource, shown } from "./describe";

const operation = (changes: Partial<ServerOperation>): ServerOperation => ({
  opid: 1,
  op: "command",
  ns: "shop.orders",
  command: null,
  commandName: null,
  seconds: 0,
  planSummary: null,
  client: "10.0.0.5:51000",
  appName: null,
  user: null,
  description: "conn4",
  progress: null,
  message: null,
  waitingForLock: false,
  killPending: false,
  internal: false,
  ...changes,
});

describe("operations in progress", () => {
  it("says what an operation does", () => {
    expect(describeOperation(operation({ op: "query", commandName: "find" }))).toBe("Reading orders");
    expect(describeOperation(operation({ commandName: "aggregate", ns: "shop.$cmd" }))).toBe(
      "Running a pipeline on shop",
    );
    expect(describeOperation(operation({ op: "remove", commandName: "delete" }))).toBe(
      "Deleting documents from orders",
    );
    expect(describeOperation(operation({ op: "getmore" }))).toBe("Reading more results from orders");
    expect(describeOperation(operation({ commandName: "createIndexes", progress: { done: 450, total: 1000 } }))).toBe(
      "Building an index on orders: 45%",
    );
    expect(describeOperation(operation({ commandName: "hello", ns: "admin.$cmd" }))).toBe("Running hello on admin");
    expect(describeOperation(operation({ op: "none", internal: true, description: "TTLMonitor" }))).toBe(
      "TTLMonitor (MongoDB's own)",
    );
  });

  it("notes what matters about how it runs", () => {
    expect(operationNotes(operation({ planSummary: "COLLSCAN", waitingForLock: true }))).toEqual([
      { text: "Reads every document: no index serves it", warning: true },
      { text: "Waiting for a lock held by another operation", warning: true },
    ]);
    expect(operationNotes(operation({ planSummary: "IXSCAN { status: 1 }" }))).toEqual([
      { text: "Uses the index { status: 1 }", warning: false },
    ]);
  });

  it("says who runs it and for how long", () => {
    expect(operationSource(operation({ appName: "MongoDB Compass", user: "ada@admin" }))).toBe(
      "MongoDB Compass, as ada@admin",
    );
    expect(operationSource(operation({}))).toBe("10.0.0.5:51000");
    expect(operationSource(operation({ internal: true }))).toBe("MongoDB itself");
    expect(formatSeconds(0.4)).toBe("under a second");
    expect(formatSeconds(42.9)).toBe("42 s");
    expect(formatSeconds(125)).toBe("2 min 5 s");
    expect(formatSeconds(3 * 3600 + 7 * 60)).toBe("3 h 7 min");
  });

  it("filters by origin and duration", () => {
    expect(shown(operation({ internal: true }), false, 0)).toBe(false);
    expect(shown(operation({ internal: true }), true, 0)).toBe(true);
    expect(shown(operation({ seconds: 2 }), false, 5)).toBe(false);
  });
});
