import { formatShell } from "../../lib/shellSyntax";
import type { EJson, ProfiledOperation } from "../../services/mongoApiService";
import { LOCALE } from "../../lib/format";

// The operations the profiler recorded, grouped by the shape of their query: the same fields and
// operators with any values, so that a query run a thousand times with different ids is one row.

type EJsonObject = { [key: string]: EJson };
const isObject = (value: EJson): value is EJsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const VALUE = "?";

// { status: "paid", total: { $gt: 5 } } -> { status: ?, total: { $gt: ? } }
export function shapeOf(value: EJson): EJson {
  if (Array.isArray(value)) {
    // $and, $or and $in keep their structure; plain lists of values become one value.
    return value.some((item) => isObject(item) && Object.keys(item).some((key) => !key.startsWith("$")))
      ? value.map(shapeOf)
      : VALUE;
  }
  if (!isObject(value)) return VALUE;

  const keys = Object.keys(value);
  // Wrappers such as { $oid: … } or { $date: … } are values.
  if (keys.length === 1 && /^\$(oid|date|number\w+|regularExpression|binary|uuid|timestamp)$/.test(keys[0]))
    return VALUE;

  return Object.fromEntries(keys.sort().map((key) => [key, shapeOf(value[key])]));
}

export const shapeText = (shape: EJson) => formatShell(shape).replace(/"\?"/g, "?");

export interface OperationGroup {
  key: string;
  ns: string;
  // What ran: find, aggregate, update…
  kind: string;
  // The query's shape, or null for operations without one.
  shape: string | null;
  count: number;
  totalMillis: number;
  maxMillis: number;
  docsExamined: number;
  returned: number;
  plans: string[];
  // The latest of them, to show and open.
  latest: ProfiledOperation;
}

const kindOf = (operation: ProfiledOperation) =>
  operation.commandName && operation.op === "command"
    ? operation.commandName
    : operation.op === "query"
      ? (operation.commandName ?? "find")
      : operation.op;

// Groups, the ones that took most time in all first.
export function groupOperations(operations: ProfiledOperation[]): OperationGroup[] {
  const groups = new Map<string, OperationGroup>();

  for (const operation of operations) {
    const shape = operation.filter !== null ? shapeText(shapeOf(operation.filter)) : null;
    const sort = operation.sort !== null ? shapeText(operation.sort) : "";
    const kind = kindOf(operation);
    const key = [operation.ns, kind, shape ?? "", sort].join("\0");

    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        key,
        ns: operation.ns,
        kind,
        shape: shape && sort ? `${shape}  sort ${sort}` : shape,
        count: 1,
        totalMillis: operation.millis,
        maxMillis: operation.millis,
        docsExamined: operation.docsExamined ?? 0,
        returned: operation.returned ?? 0,
        plans: operation.planSummary ? [operation.planSummary] : [],
        // Operations come newest first, so the first one seen is the latest.
        latest: operation,
      });
      continue;
    }
    group.count += 1;
    group.totalMillis += operation.millis;
    group.maxMillis = Math.max(group.maxMillis, operation.millis);
    group.docsExamined += operation.docsExamined ?? 0;
    group.returned += operation.returned ?? 0;
    if (operation.planSummary && !group.plans.includes(operation.planSummary)) group.plans.push(operation.planSummary);
  }

  return [...groups.values()].sort((a, b) => b.totalMillis - a.totalMillis || b.count - a.count);
}

export interface GroupNote {
  text: string;
  warning: boolean;
}

// What makes a group slow, in words.
export function groupNotes(group: OperationGroup): GroupNote[] {
  const notes: GroupNote[] = [];
  if (group.plans.some((plan) => plan.startsWith("COLLSCAN"))) {
    notes.push({ text: "Reads every document of the collection: no index serves it", warning: true });
  }
  if (group.docsExamined > 0) {
    const ratio = group.returned > 0 ? group.docsExamined / group.returned : Infinity;
    if (ratio >= 10) {
      notes.push({
        text:
          group.returned > 0
            ? `Examines ${Math.round(ratio).toLocaleString(LOCALE)} documents for each one it returns`
            : `Examines ${group.docsExamined.toLocaleString(LOCALE)} documents and returns none`,
        warning: true,
      });
    }
  }
  if (group.plans.some((plan) => plan.includes("SORT") && !plan.includes("IXSCAN"))) {
    notes.push({ text: "Sorts in memory", warning: true });
  }
  const indexes = group.plans.filter((plan) => plan.startsWith("IXSCAN"));
  if (indexes.length > 0 && notes.length === 0) notes.push({ text: `Uses ${indexes.join(", ")}`, warning: false });
  return notes;
}

// The collection of "database.collection".
export const collectionOf = (ns: string) => ns.slice(ns.indexOf(".") + 1);

export const LEVELS = [
  { level: 0, label: "Off" },
  { level: 1, label: "Slow operations" },
  { level: 2, label: "Every operation" },
] as const;

export function describeSettings(level: number, slowms: number): string {
  if (level === 0) return "The profiler is off: nothing new is recorded.";
  if (level === 1) return `Recording the operations slower than ${slowms.toLocaleString(LOCALE)} ms.`;
  return "Recording every operation: this slows the server, turn it back when done.";
}
