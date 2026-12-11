import type { EJson, IndexKey, QueryPlan } from "../../services/mongoApiService";
import { LOCALE } from "../../lib/format";

// Extended JSON wrappers: an object made of these is a value, not a set of operators.
const VALUE_WRAPPERS = new Set([
  "$oid",
  "$date",
  "$numberInt",
  "$numberLong",
  "$numberDouble",
  "$numberDecimal",
  "$binary",
  "$uuid",
  "$regularExpression",
  "$timestamp",
  "$minKey",
  "$maxKey",
  "$symbol",
  "$code",
  "$scope",
  "$dbPointer",
  "$undefined",
]);

const MAX_KEYS = 6;

type Json = EJson;
type JsonObject = { [key: string]: Json };

const isObject = (value: Json): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isWrappedValue = (value: JsonObject) => {
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => VALUE_WRAPPERS.has(key));
};

export type Proposal =
  // The index that would serve the filter and sort.
  | { kind: "index"; keys: IndexKey[] }
  // Why no single index can be proposed.
  | { kind: "none"; reason: string };

interface Usage {
  equality: string[];
  range: string[];
  // Why part of the filter can't use the index proposed.
  obstacle: string | null;
}

// How each field of a filter is used: compared for equality, or over a range (anything else that narrows).
function usage(filter: JsonObject, sorted: boolean): Usage {
  const result: Usage = { equality: [], range: [], obstacle: null };

  const visit = (clause: JsonObject) => {
    for (const [key, value] of Object.entries(clause)) {
      if (key === "$and" && Array.isArray(value)) {
        value.filter(isObject).forEach(visit);
      } else if (key === "$or" || key === "$nor") {
        result.obstacle ??= "it combines conditions with or, and each of them would need an index of its own";
      } else if (key === "$text") {
        result.obstacle ??= "a text search needs a text index";
      } else if (key === "$expr" || key === "$where") {
        result.obstacle ??= "an expression compares fields in a way no index can serve";
      } else if (key.startsWith("$")) {
        // Other top-level operators, such as $comment, don't select documents.
      } else if (!isObject(value) || isWrappedValue(value)) {
        result.equality.push(key);
      } else {
        const operators = Object.keys(value);
        const equality =
          operators.length > 0 && operators.every((operator) => operator === "$eq" || (operator === "$in" && !sorted));
        (equality ? result.equality : result.range).push(key);
      }
    }
  };

  visit(filter);
  return result;
}

const parse = (text: string): JsonObject | null => {
  if (!text.trim()) return {};

  try {
    const value = JSON.parse(text) as Json;
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
};

// The index that serves a filter and a sort best, by the rule MongoDB recommends: fields compared for
// equality first, then the sort fields in their directions, then fields compared over a range.
export function proposeIndex(filterText: string, sortText: string): Proposal | null {
  const filter = parse(filterText);
  const sort = parse(sortText);
  if (!filter || !sort) return null;

  const sortKeys: IndexKey[] = Object.entries(sort).map(([field, direction]) => ({
    field,
    kind: direction === -1 || (isObject(direction) && direction.$numberInt === "-1") ? "desc" : "asc",
  }));
  const used = usage(filter, sortKeys.length > 0);

  if (used.obstacle) return { kind: "none", reason: `No single index can serve this filter: ${used.obstacle}.` };

  const keys: IndexKey[] = [];
  const add = (key: IndexKey) => {
    if (!keys.some((other) => other.field === key.field)) keys.push(key);
  };

  used.equality.forEach((field) => add({ field, kind: "asc" }));
  sortKeys.forEach(add);
  used.range.forEach((field) => add({ field, kind: "asc" }));

  if (keys.length === 0) return null;
  if (keys[0].field === "_id" && used.equality.includes("_id")) {
    return { kind: "none", reason: "The filter finds documents by _id, which always has an index." };
  }

  return { kind: "index", keys: keys.slice(0, MAX_KEYS) };
}

// Whether an index of the plan already has the proposed keys first, in the same directions or all reversed.
export function alreadyServed(keys: IndexKey[], plan: QueryPlan): boolean {
  return plan.indexes.some((index) => {
    if (!isObject(index.keys)) return false;

    const pattern = Object.entries(index.keys).map(([field, value]) => ({ field, direction: numberOf(value) }));
    if (pattern.length < keys.length) return false;

    const sign = (key: IndexKey) => (key.kind === "desc" ? -1 : 1);
    const same = keys.every(
      (key, position) => pattern[position].field === key.field && pattern[position].direction === sign(key),
    );
    const reversed = keys.every(
      (key, position) => pattern[position].field === key.field && pattern[position].direction === -sign(key),
    );

    return same || reversed;
  });
}

function numberOf(value: Json): number | null {
  if (typeof value === "number") return value;
  if (isObject(value)) {
    const text = value.$numberInt ?? value.$numberLong ?? value.$numberDouble;
    return typeof text === "string" ? Number(text) : null;
  }
  return null;
}

// The query reads far more than it returns: a better index would read less.
export function readsTooMuch(plan: QueryPlan): boolean {
  const measured = plan.measured;
  if (!measured) return false;

  const read = Math.max(measured.documentsExamined, measured.keysExamined);
  return read > 1000 && read > measured.returned * 10;
}

export const needsBetterIndex = (plan: QueryPlan) => plan.collectionScan || plan.inMemorySort || readsTooMuch(plan);

export type Tone = "good" | "warning" | "neutral";

// A few words for the results bar.
export function planBadge(plan: QueryPlan): { tone: Tone; text: string } {
  if (plan.byId) return { tone: "good", text: "Found by _id" };

  const named = plan.indexes.filter((index) => index.name !== "_id_");
  const sort = plan.inMemorySort ? ", sorted in memory" : "";

  if (plan.collectionScan) {
    return { tone: "warning", text: named.length > 0 ? `Partly without an index${sort}` : `No index${sort}` };
  }
  if (plan.indexes.length > 0) {
    const first = (named[0] ?? plan.indexes[0]).name;
    const more = plan.indexes.length > 1 ? ` +${plan.indexes.length - 1}` : "";
    return { tone: plan.inMemorySort ? "warning" : "good", text: `Index ${first}${more}${sort}` };
  }

  return { tone: "neutral", text: plan.inMemorySort ? "Sorted in memory" : "No index needed" };
}

const plural = (count: number, one: string, many: string) => `${count.toLocaleString(LOCALE)} ${count === 1 ? one : many}`;

// What the plan means, in sentences.
export function describePlan(plan: QueryPlan, filtered: boolean): string[] {
  const lines: string[] = [];
  const named = plan.indexes.filter((index) => index.name !== "_id_");

  if (plan.byId) {
    lines.push("MongoDB goes straight to the document by its _id, the fastest way there is.");
  } else if (plan.collectionScan && named.length === 0) {
    lines.push(
      filtered
        ? "No index serves this filter: MongoDB reads every document of the collection and keeps those that match. On a large collection this is slow, and counting the matches reads them all again."
        : "Without a filter, MongoDB reads the documents in the order they are stored.",
    );
  } else if (plan.collectionScan) {
    lines.push(
      `MongoDB uses ${named.map((index) => index.name).join(", ")} for part of the filter, and reads every document for the rest.`,
    );
  } else if (named.length === 1) {
    lines.push(`MongoDB uses the index ${named[0].name} to find the documents, instead of reading them all.`);
  } else if (named.length > 1) {
    lines.push(`MongoDB combines the indexes ${named.map((index) => index.name).join(", ")} to find the documents.`);
  }

  if (plan.inMemorySort) {
    lines.push(
      "It sorts the documents in memory after finding them, as no index has them in that order. This slows down as the results grow, and fails past 100 MB unless the server may use the disk.",
    );
  }

  if (plan.measured) {
    const { returned, keysExamined, documentsExamined, millis } = plan.measured;
    lines.push(
      `For this page it read ${plural(keysExamined, "index key", "index keys")} and ${plural(documentsExamined, "document", "documents")} to return ${plural(returned, "document", "documents")}, in ${millis === 0 ? "under a millisecond" : plural(millis, "millisecond", "milliseconds")}.`,
    );
    if (readsTooMuch(plan) && !plan.collectionScan) {
      lines.push("That is far more than it returns: an index closer to the filter would read less.");
    }
  }

  return lines;
}

// An index's keys as MongoDB writes them, e.g. { status: 1, createdAt: -1 }.
export const keysText = (keys: IndexKey[]) =>
  `{ ${keys.map((key) => `${key.field}: ${key.kind === "desc" ? -1 : key.kind === "asc" ? 1 : `"${key.kind}"`}`).join(", ")} }`;
