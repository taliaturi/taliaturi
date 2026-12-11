import type { ServerMetrics } from "../../services/mongoApiService";

// Readings of the server's counters turned into what the charts show: operations per second, the
// connections open, memory, and the network, one point per reading.

export const OPERATIONS = ["insert", "query", "update", "delete", "getmore", "command"] as const;
export type Operation = (typeof OPERATIONS)[number];

export interface Point {
  at: number;
  operations: Record<Operation, number>;
  connections: number;
  residentMemory: number | null;
  virtualMemory: number | null;
  // Kilobytes per second.
  networkIn: number;
  networkOut: number;
}

// Two minutes at one reading a second.
export const WINDOW = 120;

// The point between two readings, or null when the server restarted or the clock went backwards.
export function pointBetween(previous: ServerMetrics, next: ServerMetrics): Point | null {
  const seconds = (next.at - previous.at) / 1000;
  if (seconds <= 0 || next.uptime < previous.uptime) return null;

  const rate = (before: number, after: number) => Math.max(after - before, 0) / seconds;
  const operations = Object.fromEntries(
    OPERATIONS.map((name) => [name, rate(previous.opcounters[name], next.opcounters[name])]),
  ) as Record<Operation, number>;

  return {
    at: next.at,
    operations,
    connections: next.connections,
    residentMemory: next.residentMemory,
    virtualMemory: next.virtualMemory,
    networkIn: rate(previous.bytesIn, next.bytesIn) / 1024,
    networkOut: rate(previous.bytesOut, next.bytesOut) / 1024,
  };
}

// Keeps the latest points of the window.
export const withPoint = (points: Point[], point: Point) => [...points, point].slice(-WINDOW);

export interface BusyCollection {
  ns: string;
  // Share of the time spent on collections in the interval, 0 to 1.
  share: number;
  readMillis: number;
  writeMillis: number;
  operations: number;
}

// The collections the server spent most time on between two readings of top, busiest first.
export function busiest(previous: ServerMetrics | null, next: ServerMetrics, limit = 8): BusyCollection[] | null {
  if (!next.namespaces || !previous?.namespaces) return next.namespaces ? [] : null;
  const before = new Map(previous.namespaces.map((entry) => [entry.ns, entry]));

  const changes = next.namespaces.flatMap((entry) => {
    const old = before.get(entry.ns);
    const read = entry.readMicros - (old?.readMicros ?? 0);
    const write = entry.writeMicros - (old?.writeMicros ?? 0);
    const operations = entry.count - (old?.count ?? 0);
    // Counters that went down belong to a collection dropped and created again.
    if (read < 0 || write < 0 || operations <= 0) return [];
    return [{ ns: entry.ns, read, write, operations }];
  });
  const total = changes.reduce((sum, change) => sum + change.read + change.write, 0);

  return changes
    .map((change) => ({
      ns: change.ns,
      share: total > 0 ? (change.read + change.write) / total : 0,
      readMillis: change.read / 1000,
      writeMillis: change.write / 1000,
      operations: change.operations,
    }))
    .sort((a, b) => b.share - a.share || b.operations - a.operations)
    .slice(0, limit);
}

// A round top for the vertical axis: 1, 2, 2.5 or 5 times a power of ten, above the largest value.
export function niceMax(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * power >= value) ?? 10;
  return step * power;
}

// 0.4, 12, 1.5k, 2.3M
export function compact(value: number): string {
  if (value >= 1e6) return `${(value / 1e6).toFixed(value >= 1e7 ? 0 : 1)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(value >= 1e4 ? 0 : 1)}k`;
  if (value >= 10 || value === 0) return String(Math.round(value));
  return value.toFixed(1);
}

// How long the server has been up, in the two largest units: "18 minutes", "3 hours 12 minutes", "2 days 4 hours".
export function uptimeText(seconds: number): string {
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (minutes < 1) return "less than a minute";
  if (hours < 1) return unit(minutes, "minute");
  if (days < 1) return minutes % 60 ? `${unit(hours, "hour")} ${unit(minutes % 60, "minute")}` : unit(hours, "hour");
  return hours % 24 ? `${unit(days, "day")} ${unit(hours % 24, "hour")}` : unit(days, "day");
}
