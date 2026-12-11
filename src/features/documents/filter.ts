import { classify } from "../../lib/ejson";
import type { EJson } from "../../services/mongoApiService";
import { DATE_OPERATORS, dateClause, isDateOperator } from "./relativeDates";

export type Operator =
  | "eq"
  | "ne"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "startsWith"
  | "endsWith"
  | "exists"
  | "notExists"
  // Dates kept in words and turned into dates when the filter runs; see relativeDates.ts.
  | "within"
  | "olderThan"
  | "during"
  | "onDay";

// How a typed value is interpreted. "raw" keeps a value taken from a document exactly as it is.
export type ValueKind = "auto" | "string" | "number" | "boolean" | "date" | "objectId" | "null" | "raw";

export type MatchMode = "all" | "any";

export interface Condition {
  id: string;
  // Dotted path, without array indexes: MongoDB matches array elements through the plain path.
  field: string;
  operator: Operator;
  // Extended JSON value; unused by the exists operators.
  value: EJson;
}

// Conditions combined the opposite way to the filter they belong to: with "or" inside a filter
// that matches all of its items, with "and" inside one that matches any.
export interface ConditionGroup {
  id: string;
  group: Condition[];
}

export type FilterItem = Condition | ConditionGroup;

export const isGroup = (item: FilterItem): item is ConditionGroup => "group" in item;

// The field of a condition that searches every field rather than one. Its operator is always "contains".
export const ANY_FIELD = "*";

export const isSearch = (condition: Condition) => condition.field === ANY_FIELD;

export const hasSearch = (items: FilterItem[]) =>
  items.some((item) => (isGroup(item) ? item.group.some(isSearch) : isSearch(item)));

// A group needs at least two conditions to mean anything: one is just that condition, none is nothing.
export function normalizeItems(items: FilterItem[]): FilterItem[] {
  return items.flatMap((item) => {
    if (!isGroup(item) || item.group.length > 1) return [item];
    return item.group;
  });
}

// The items without the condition `id`, wherever it is, so that the rest of a filter can be run on its own.
export function withoutCondition(items: FilterItem[], id: string): FilterItem[] {
  return normalizeItems(
    items.flatMap((item): FilterItem[] => {
      if (!isGroup(item)) return item.id === id ? [] : [item];
      return [{ ...item, group: item.group.filter((condition) => condition.id !== id) }];
    }),
  ).filter((item) => !isGroup(item) || item.group.length > 0);
}

export interface Sort {
  field: string;
  direction: 1 | -1;
}

export interface FieldInfo {
  path: string;
  // BSON type names seen for this field, e.g. ["String", "Null"].
  types: string[];
}

export const OPERATOR_LABEL: Record<Operator, string> = {
  eq: "is",
  ne: "is not",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  contains: "contains",
  startsWith: "starts with",
  endsWith: "ends with",
  exists: "exists",
  notExists: "does not exist",
  within: "in the last",
  olderThan: "older than",
  during: "during",
  onDay: "on day",
};

const TEXT_OPERATORS: Operator[] = ["contains", "startsWith", "endsWith"];
const RANGE_OPERATORS: Operator[] = ["gt", "gte", "lt", "lte"];
const PRESENCE_OPERATORS: Operator[] = ["exists", "notExists"];

export const isTextOperator = (operator: Operator) => TEXT_OPERATORS.includes(operator);
export const needsValue = (operator: Operator) => !PRESENCE_OPERATORS.includes(operator);

export function operatorsFor(kind: ValueKind): Operator[] {
  switch (kind) {
    case "auto":
    case "string":
      return ["eq", "ne", ...TEXT_OPERATORS, ...RANGE_OPERATORS, ...PRESENCE_OPERATORS];
    case "date":
      return [...DATE_OPERATORS, "eq", "ne", ...RANGE_OPERATORS, ...PRESENCE_OPERATORS];
    case "number":
    case "raw":
      return ["eq", "ne", ...RANGE_OPERATORS, ...PRESENCE_OPERATORS];
    default:
      return ["eq", "ne", ...PRESENCE_OPERATORS];
  }
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function textOf(value: EJson): string {
  if (typeof value === "string") return value;

  const classified = classify(value);
  return classified.kind === "scalar" ? classified.text : JSON.stringify(value);
}

const NUMBER_TYPES = ["Int32", "Int64", "Double", "Decimal128", "Number"];

// What a search matches: the text inside any string field, and the same number or ObjectId in fields
// of those types. MongoDB has no "any field" operator, so only the fields known so far are searched.
export function searchClause(text: string, fields: FieldInfo[]): { [key: string]: EJson } {
  const trimmed = text.trim();
  const pathsOf = (types: string[]) =>
    fields.filter((field) => field.types.some((type) => types.includes(type))).map((field) => field.path);

  const clauses: { [key: string]: EJson }[] = pathsOf(["String"]).map((path) => ({
    [path]: { $regex: escapeRegex(trimmed), $options: "i" },
  }));

  const number = Number(trimmed);
  const exactNumber = DECIMAL.test(trimmed) && (INTEGER.test(trimmed) ? Number.isSafeInteger(number) : Number.isFinite(number));

  if (exactNumber) {
    clauses.push(...pathsOf(NUMBER_TYPES).map((path) => ({ [path]: number })));
  }

  if (OBJECT_ID.test(trimmed)) {
    clauses.push(...pathsOf(["ObjectId"]).map((path) => ({ [path]: { $oid: trimmed.toLowerCase() } })));
  }

  // Nowhere to look: a search that matches nothing, rather than no filter at all.
  if (clauses.length === 0) return { $expr: false };

  return clauses.length === 1 ? clauses[0] : { $or: clauses };
}

function toClause({ field, operator, value }: Condition, fields: FieldInfo[], now: Date): { [key: string]: EJson } {
  if (field === ANY_FIELD) return searchClause(textOf(value), fields);
  if (isDateOperator(operator)) return dateClause(field, operator, value, now);

  switch (operator) {
    case "contains":
      return { [field]: { $regex: escapeRegex(textOf(value)), $options: "i" } };
    case "startsWith":
      return { [field]: { $regex: `^${escapeRegex(textOf(value))}`, $options: "i" } };
    case "endsWith":
      return { [field]: { $regex: `${escapeRegex(textOf(value))}$`, $options: "i" } };
    case "exists":
      return { [field]: { $exists: true } };
    case "notExists":
      return { [field]: { $exists: false } };
    default:
      return { [field]: { [`$${operator}`]: value } };
  }
}

// Returns the filter as Extended JSON text, or "" when there are no conditions.
// `fields` are the ones a search looks in; dates in words are counted back from `now`.
export function compileFilter(items: FilterItem[], match: MatchMode, fields: FieldInfo[] = [], now = new Date()): string {
  const [outer, inner] = match === "all" ? ["$and", "$or"] : ["$or", "$and"];
  const clause = (condition: Condition) => toClause(condition, fields, now);

  const clauses = normalizeItems(items).map((item) =>
    isGroup(item) ? { [inner]: item.group.map(clause) } : clause(item),
  );

  if (clauses.length === 0) return "";
  if (clauses.length === 1) return JSON.stringify(clauses[0]);

  return JSON.stringify({ [outer]: clauses });
}

export function compileSort(sort: Sort | null): string {
  return sort ? JSON.stringify({ [sort.field]: sort.direction }) : "";
}

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
export const INTEGER = /^[+-]?\d+$/;
export const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const INT32_MAX = 2147483647n;
const INT64_MAX = 9223372036854775807n;

export function detectKind(text: string): Exclude<ValueKind, "auto" | "raw"> {
  const trimmed = text.trim();

  if (OBJECT_ID.test(trimmed)) return "objectId";
  if (DECIMAL.test(trimmed)) return "number";
  if (/^(true|false)$/i.test(trimmed)) return "boolean";
  if (trimmed === "null") return "null";
  if (ISO_DATE.test(trimmed)) return "date";

  return "string";
}

export type ParsedValue = { ok: true; value: EJson } | { ok: false; error: string };

const fail = (error: string): ParsedValue => ({ ok: false, error });

function parseNumber(text: string): ParsedValue {
  if (INTEGER.test(text)) {
    const integer = BigInt(text);
    const magnitude = integer < 0n ? -integer : integer;

    if (magnitude <= INT32_MAX) return { ok: true, value: Number(integer) };
    // Beyond 32 bits a JSON number could lose precision, so it travels as text.
    if (magnitude <= INT64_MAX) return { ok: true, value: { $numberLong: integer.toString() } };
  }

  return DECIMAL.test(text) ? { ok: true, value: Number(text) } : fail("Enter a number, e.g. 42 or 3.14");
}

function parseDate(text: string): ParsedValue {
  // A bare date would be read as UTC midnight; make it local like the values with a time.
  const millis = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00` : text.replace(" ", "T"));

  return Number.isNaN(millis)
    ? fail("Enter a date, e.g. 2026-01-31 or 2026-01-31T14:30")
    : { ok: true, value: { $date: { $numberLong: String(millis) } } };
}

export function parseValue(text: string, kind: Exclude<ValueKind, "raw">): ParsedValue {
  const resolved = kind === "auto" ? detectKind(text) : kind;
  const trimmed = text.trim();

  switch (resolved) {
    case "string":
      return { ok: true, value: text };
    case "number":
      return parseNumber(trimmed);
    case "boolean":
      return /^(true|false)$/i.test(trimmed)
        ? { ok: true, value: trimmed.toLowerCase() === "true" }
        : fail("Enter true or false");
    case "date":
      return parseDate(trimmed);
    case "objectId":
      return OBJECT_ID.test(trimmed)
        ? { ok: true, value: { $oid: trimmed.toLowerCase() } }
        : fail("An ObjectId is 24 hexadecimal characters");
    case "null":
      return { ok: true, value: null };
  }
}

const KIND_BY_TYPE: Record<string, ValueKind> = {
  String: "string",
  Int32: "number",
  Int64: "number",
  Double: "number",
  Number: "number",
  Boolean: "boolean",
  Date: "date",
  ObjectId: "objectId",
  Null: "null",
};

// Kind of an existing value. Types that can't be retyped faithfully (Decimal128, UUID…) stay raw.
export function kindOfValue(value: EJson): ValueKind {
  const classified = classify(value);
  return classified.kind === "scalar" ? (KIND_BY_TYPE[classified.type] ?? "raw") : "raw";
}

// Best kind for typing a new value into a field, from the types seen in the documents.
export function kindOfField(fields: FieldInfo[], path: string): ValueKind {
  const types = fields.find((field) => field.path === path)?.types ?? [];

  for (const type of types) {
    const kind = type === "Decimal128" ? "number" : KIND_BY_TYPE[type];
    if (kind && kind !== "null") return kind;
  }

  return "auto";
}

const pad = (value: number, length = 2) => String(value).padStart(length, "0");

// Local time in the format a datetime-local input expects, milliseconds included.
export function toLocalInput(millis: number): string {
  const date = new Date(millis);

  return (
    `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  );
}

// Text shown in the editor for an existing value.
export function valueToText(value: EJson, kind: ValueKind): string {
  if (kind === "null") return "";

  if (kind === "date" && typeof value === "object" && value !== null && !Array.isArray(value)) {
    const date = value.$date;
    const millis =
      typeof date === "string"
        ? Date.parse(date)
        : Number(typeof date === "object" && date !== null && !Array.isArray(date) ? date.$numberLong : Number.NaN);

    if (!Number.isNaN(millis)) return toLocalInput(millis);
  }

  return textOf(value);
}

const MAX_FIELDS = 400;
const MAX_DEPTH = 6;
const MAX_ARRAY_SAMPLE = 20;

// Adds the fields found in `documents` to `known`, keeping first-seen order.
export function mergeSchema(known: FieldInfo[], documents: { [key: string]: EJson }[]): FieldInfo[] {
  const types = new Map(known.map((field) => [field.path, new Set(field.types)]));

  const add = (path: string, type: string) => {
    const seen = types.get(path);

    if (seen) {
      seen.add(type);
    } else if (types.size < MAX_FIELDS) {
      types.set(path, new Set([type]));
    }
  };

  const walk = (value: EJson, path: string, depth: number) => {
    const classified = classify(value);

    if (classified.kind === "scalar") {
      add(path, classified.type);
    } else if (classified.kind === "array") {
      add(path, "Array");
      // Elements share the array's own path, which is how MongoDB queries them.
      classified.items.slice(0, MAX_ARRAY_SAMPLE).forEach((item) => walk(item, path, depth));
    } else {
      if (path) add(path, "Object");

      if (depth < MAX_DEPTH) {
        for (const [key, child] of classified.entries) {
          walk(child, path ? `${path}.${key}` : key, depth + 1);
        }
      }
    }
  };

  documents.forEach((document) => walk(document, "", 0));

  return [...types].map(([path, seen]) => ({ path, types: [...seen] }));
}
