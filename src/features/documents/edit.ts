import { classify } from "../../lib/ejson";
import type { EJson } from "../../services/mongoApiService";
import { DECIMAL, INTEGER, parseValue, valueToText, type ParsedValue } from "./filter";

// What a value can be edited as: a BSON type, or "JSON" for a whole object or array written as
// Extended JSON. The type is always explicit, so saving never changes it by accident.
export const EDIT_TYPES = [
  "String",
  "Int32",
  "Int64",
  "Double",
  "Decimal128",
  "Boolean",
  "Date",
  "ObjectId",
  "Null",
  "JSON",
] as const;

export type EditType = (typeof EDIT_TYPES)[number];

const INT32_MIN = -2147483648n;
const INT32_MAX = 2147483647n;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

// Returns null for values that have no text form to edit (binary data, regular expressions…).
export function editTypeOf(value: EJson): EditType | null {
  const classified = classify(value);

  if (classified.kind !== "scalar") return "JSON";
  // A bare JSON number only appears in relaxed Extended JSON, where it stands for a double.
  if (classified.type === "Number") return "Double";

  return (EDIT_TYPES as readonly string[]).includes(classified.type) ? (classified.type as EditType) : null;
}

export function textForEdit(value: EJson, type: EditType): string {
  if (type === "Null") return "";
  if (type === "JSON") return JSON.stringify(value, null, 2);
  if (type === "Date") return valueToText(value, "date");

  const classified = classify(value);
  return classified.kind === "scalar" ? classified.text : "";
}

const fail = (error: string): ParsedValue => ({ ok: false, error });

function parseInteger(text: string, min: bigint, max: bigint, key: "$numberInt" | "$numberLong", name: string): ParsedValue {
  if (!INTEGER.test(text)) {
    return fail(`${name} takes a whole number. Change the type to Double or Decimal128 for decimals.`);
  }

  const integer = BigInt(text);

  if (integer < min || integer > max) {
    return fail(
      name === "Int32"
        ? "Too large for Int32. Change the type to Int64."
        : "Too large for Int64. Change the type to Decimal128.",
    );
  }

  return { ok: true, value: { [key]: integer.toString() } };
}

export function parseTyped(text: string, type: EditType): ParsedValue {
  const trimmed = text.trim();

  switch (type) {
    case "String":
      return { ok: true, value: text };
    case "Int32":
      return parseInteger(trimmed, INT32_MIN, INT32_MAX, "$numberInt", "Int32");
    case "Int64":
      return parseInteger(trimmed, INT64_MIN, INT64_MAX, "$numberLong", "Int64");
    case "Double":
      return DECIMAL.test(trimmed) || /^(NaN|-?Infinity)$/.test(trimmed)
        ? { ok: true, value: { $numberDouble: trimmed } }
        : fail("Enter a number, e.g. 42 or 3.14");
    case "Decimal128":
      return DECIMAL.test(trimmed) ? { ok: true, value: { $numberDecimal: trimmed } } : fail("Enter a number, e.g. 19.99");
    case "Boolean":
      return parseValue(trimmed, "boolean");
    case "Date":
      return parseValue(trimmed, "date");
    case "ObjectId":
      return parseValue(trimmed, "objectId");
    case "Null":
      return { ok: true, value: null };
    case "JSON":
      return parseComposite(text);
  }
}

function parseComposite(text: string): ParsedValue {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return fail(trimmedOrEmpty(text) ? (error instanceof Error ? error.message : "Invalid JSON") : "Enter a JSON object or array");
  }

  return typeof parsed === "object" && parsed !== null
    ? { ok: true, value: parsed as EJson }
    : fail("Enter a JSON object { … } or array [ … ]; for a single value choose its type instead");
}

const trimmedOrEmpty = (text: string) => text.trim() !== "";

export const sameValue = (a: EJson, b: EJson) => JSON.stringify(a) === JSON.stringify(b);

type EJsonDocument = { [key: string]: EJson };

// Explains why `path` can't be added to `document`, or returns null when it can.
export function newFieldProblem(document: EJsonDocument, path: string): string | null {
  const segments = path.split(".");

  if (path === "") return "Enter a field name";
  if (segments.some((segment) => segment === "")) return "A field name can't be empty or end with a dot";
  if (segments.some((segment) => segment.startsWith("$"))) return "A field name can't start with $";
  if (segments[0] === "_id") return "The _id of a document cannot be changed";

  let current: EJson = document;

  for (const [index, segment] of segments.entries()) {
    const classified = classify(current);
    const at = segments.slice(0, index).join(".");

    if (classified.kind === "scalar") return `"${at}" holds a value, so it can't contain fields`;
    if (classified.kind === "array") return `"${at}" is an array: add an item with the + next to it, or with Add item in its menu`;

    const entry = classified.entries.find(([key]) => key === segment);

    if (!entry) return null;
    current = entry[1];
  }

  return "This field already exists. Double-click its value to edit it.";
}

// Explains why the field at `location` can't be renamed to `name`, or returns null when it can.
export function renameProblem(document: EJsonDocument, location: string, name: string): string | null {
  const cut = location.lastIndexOf(".");
  const current = location.slice(cut + 1);
  const parent = cut < 0 ? document : valueAt(document, location.slice(0, cut));

  if (name === "") return "Enter the new name";
  if (name === current) return "This is its name already";
  if (name.startsWith("$")) return "A field name can't start with $";
  if (name.includes(".")) return "A field name can't contain a dot";
  if (typeof parent === "object" && parent !== null && !Array.isArray(parent) && name in parent) {
    return `There is already a field named ${name} here`;
  }

  return null;
}

export type ParsedDocument = { ok: true; document: EJsonDocument } | { ok: false; error: string };

export function parseDocumentText(text: string): ParsedDocument {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Invalid JSON" };
  }

  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? { ok: true, document: parsed as EJsonDocument }
    : { ok: false, error: "A document must be a JSON object: { … }" };
}

// The value at a location such as "items.0.qty", or undefined when the document has nothing there.
export function valueAt(document: EJsonDocument, location: string): EJson | undefined {
  let current: EJson | undefined = document;

  for (const segment of location.split(".")) {
    if (Array.isArray(current)) {
      current = current[Number(segment)];
    } else if (typeof current === "object" && current !== null) {
      current = current[segment];
    } else {
      return undefined;
    }
  }

  return current;
}

// Removing an element of an array means writing the array back without it: taking the element
// out with $unset would leave a null in its place. Returns where the array is, what it holds
// and what it should hold, or null when `location` is not an element of an array.
export function arrayWithoutItem(
  document: EJsonDocument,
  location: string,
): { location: string; before: EJson[]; after: EJson[] } | null {
  const cut = location.lastIndexOf(".");
  if (cut < 0) return null;

  const before = valueAt(document, location.slice(0, cut));
  const index = Number(location.slice(cut + 1));

  if (!Array.isArray(before) || !Number.isInteger(index) || index < 0 || index >= before.length) {
    return null;
  }

  return { location: location.slice(0, cut), before, after: before.filter((_, position) => position !== index) };
}

// A copy that the server will give a new _id to.
export function withoutId(document: EJsonDocument): EJsonDocument {
  return Object.fromEntries(Object.entries(document).filter(([key]) => key !== "_id"));
}
