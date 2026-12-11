import { describe, expect, it } from "vitest";
import type { ServerMetrics } from "../../services/mongoApiService";
import { busiest, compact, niceMax, pointBetween, WINDOW, uptimeText, withPoint, type Point } from "./metrics";

const reading = (at: number, changes: Partial<ServerMetrics> = {}): ServerMetrics => ({
  at,
  uptime: at / 1000,
  opcounters: { insert: 0, query: 0, update: 0, delete: 0, getmore: 0, command: 0 },
  connections: 5,
  availableConnections: 100,
  residentMemory: 100,
  virtualMemory: 2000,
  bytesIn: 0,
  bytesOut: 0,
  namespaces: null,
  ...changes,
});

describe("performance", () => {
  it("turns counters into rates", () => {
    const point = pointBetween(
      reading(10_000),
      reading(12_000, {
        opcounters: { insert: 20, query: 4, update: 0, delete: 0, getmore: 0, command: 10 },
        bytesIn: 4096,
        bytesOut: 2048,
        connections: 9,
      }),
    );
    expect(point).toMatchObject({
      at: 12_000,
      operations: { insert: 10, query: 2, command: 5 },
      connections: 9,
      networkIn: 2,
      networkOut: 1,
    });
    // A restart, or the same reading twice, gives no point.
    expect(pointBetween(reading(10_000), reading(12_000, { uptime: 1 }))).toBeNull();
    expect(pointBetween(reading(10_000), reading(10_000))).toBeNull();
  });

  it("keeps a window of points", () => {
    let points: Point[] = [];
    for (let index = 0; index < WINDOW + 5; index += 1) {
      points = withPoint(points, pointBetween(reading(index * 1000), reading((index + 1) * 1000))!);
    }
    expect(points).toHaveLength(WINDOW);
    expect(points[0].at).toBe(6000);
  });

  it("finds the busiest collections", () => {
    const namespace = (ns: string, readMicros: number, writeMicros: number, count: number) => ({
      ns,
      readMicros,
      writeMicros,
      count,
    });
    const before = reading(0, {
      namespaces: [namespace("shop.orders", 1000, 0, 10), namespace("shop.people", 0, 0, 1)],
    });
    const after = reading(1000, {
      namespaces: [
        namespace("shop.orders", 4000, 2000, 20),
        namespace("shop.people", 2000, 0, 3),
        namespace("shop.idle", 0, 0, 0),
      ],
    });

    expect(busiest(before, after)).toEqual([
      { ns: "shop.orders", share: 5000 / 7000, readMillis: 3, writeMillis: 2, operations: 10 },
      { ns: "shop.people", share: 2000 / 7000, readMillis: 2, writeMillis: 0, operations: 2 },
    ]);
    expect(busiest(null, after)).toEqual([]);
    expect(busiest(before, reading(1000))).toBeNull();
  });

  it("rounds axes and numbers", () => {
    expect([niceMax(0), niceMax(7), niceMax(13), niceMax(240), niceMax(0.3)]).toEqual([1, 10, 20, 250, 0.5]);
    expect([compact(0), compact(0.42), compact(12.4), compact(1530), compact(23_000), compact(2_340_000)]).toEqual([
      "0",
      "0.4",
      "12",
      "1.5k",
      "23k",
      "2.3M",
    ]);
  });
});

describe("uptimeText", () => {
  it("says how long in the two largest units", () => {
    expect(uptimeText(20)).toBe("less than a minute");
    expect(uptimeText(60)).toBe("1 minute");
    expect(uptimeText(18 * 60 + 40)).toBe("18 minutes");
    expect(uptimeText(3 * 3600)).toBe("3 hours");
    expect(uptimeText(3 * 3600 + 12 * 60)).toBe("3 hours 12 minutes");
    expect(uptimeText(86400 + 3600)).toBe("1 day 1 hour");
    expect(uptimeText(2 * 86400 + 59 * 60)).toBe("2 days");
  });
});
