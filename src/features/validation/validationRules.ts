import type { CollectionSchema, EJson } from "../../services/mongoApiService";

// Validation rules written field by field and turned into the $jsonSchema MongoDB checks documents
// against; a validator written otherwise stays text.

type EJsonObject = { [key: string]: EJson };
const isObject = (value: EJson | undefined): value is EJsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const BSON_TYPES = [
  "string",
  "int",
  "long",
  "double",
  "decimal",
  "bool",
  "date",
  "objectId",
  "object",
  "array",
  "binData",
  "null",
] as const;

export interface FieldRule {
  id: string;
  // Dotted for a field inside a document: address.city.
  field: string;
  required: boolean;
  // Any of them; none means any type.
  types: string[];
  // Kept as typed, so that half-written numbers don't vanish; empty means no limit.
  minimum: string;
  maximum: string;
  minLength: string;
  maxLength: string;
  pattern: string;
  // Allowed values, one per line, read as numbers when they all are.
  allowed: string;
  description: string;
}

export const newRule = (field = ""): FieldRule => ({
  id: crypto.randomUUID(),
  field,
  required: false,
  types: [],
  minimum: "",
  maximum: "",
  minLength: "",
  maxLength: "",
  pattern: "",
  allowed: "",
  description: "",
});

const NUMERIC = new Set(["int", "long", "double", "decimal"]);
export const allowsNumbers = (rule: FieldRule) =>
  rule.types.length === 0 || rule.types.some((type) => NUMERIC.has(type));
export const allowsText = (rule: FieldRule) => rule.types.length === 0 || rule.types.includes("string");

// What stops the rules from being applied, or null.
export function rulesProblem(rules: FieldRule[]): string | null {
  const seen = new Set<string>();
  for (const rule of rules) {
    const field = rule.field.trim();
    if (!field) return "Every rule needs a field";
    if (field.startsWith("$") || field.split(".").some((part) => !part)) return `${field} is not a field name`;
    if (seen.has(field)) return `${field} has two rules`;
    seen.add(field);

    for (const [label, value] of [
      ["smallest value", rule.minimum],
      ["largest value", rule.maximum],
    ] as const) {
      if (value.trim() && !Number.isFinite(Number(value))) return `The ${label} of ${field} is not a number`;
    }
    for (const [label, value] of [
      ["shortest text", rule.minLength],
      ["longest text", rule.maxLength],
    ] as const) {
      if (value.trim() && !/^\d+$/.test(value.trim())) return `The ${label} of ${field} is not a whole number`;
    }
    if (rule.pattern) {
      try {
        new RegExp(rule.pattern);
      } catch {
        return `The pattern of ${field} is not a regular expression`;
      }
    }
  }
  return null;
}

function allowedValues(text: string): EJson[] {
  const items = text
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.every((item) => Number.isFinite(Number(item))) ? items.map(Number) : items;
}

function schemaOf(rule: FieldRule): EJsonObject {
  const schema: EJsonObject = {};
  if (rule.types.length === 1) schema.bsonType = rule.types[0];
  if (rule.types.length > 1) schema.bsonType = [...rule.types];
  if (rule.description.trim()) schema.description = rule.description.trim();
  if (rule.minimum.trim()) schema.minimum = Number(rule.minimum);
  if (rule.maximum.trim()) schema.maximum = Number(rule.maximum);
  if (rule.minLength.trim()) schema.minLength = Number(rule.minLength);
  if (rule.maxLength.trim()) schema.maxLength = Number(rule.maxLength);
  if (rule.pattern) schema.pattern = rule.pattern;
  if (rule.allowed.trim()) schema.enum = allowedValues(rule.allowed);
  return schema;
}

// The rules as { $jsonSchema: … }, fields inside documents nested as MongoDB expects.
export function toValidator(rules: FieldRule[]): EJsonObject {
  const root: EJsonObject = { bsonType: "object" };

  for (const rule of rules) {
    const parts = rule.field.trim().split(".");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      const properties = (node.properties ??= {}) as EJsonObject;
      const child = (properties[part] ??= { bsonType: "object" }) as EJsonObject;
      node = child;
    }
    const leaf = parts[parts.length - 1];
    const properties = (node.properties ??= {}) as EJsonObject;
    // A rule for a parent and for one of its fields share the parent's node.
    properties[leaf] = {
      ...schemaOf(rule),
      ...(isObject(properties[leaf]) ? pick(properties[leaf], ["properties", "required"]) : {}),
    };
    if (rule.required) node.required = [...((node.required as string[] | undefined) ?? []), leaf];
  }

  return { $jsonSchema: root };
}

const pick = (value: EJsonObject, keys: string[]) =>
  Object.fromEntries(Object.entries(value).filter(([key]) => keys.includes(key)));

const KNOWN = new Set([
  "bsonType",
  "description",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "enum",
  "properties",
  "required",
  "title",
]);

const text = (value: EJson | undefined) => {
  if (value === undefined || value === null) return "";
  if (typeof value === "number" || typeof value === "string") return String(value);
  if (isObject(value)) {
    const inner = Object.values(value)[0];
    return typeof inner === "string" ? inner : "";
  }
  return "";
};

// The rules a validator holds, or null when it says more than the rules can: it then stays text.
export function fromValidator(validator: EJson | null): FieldRule[] | null {
  if (validator === null || (isObject(validator) && Object.keys(validator).length === 0)) return [];
  if (!isObject(validator) || Object.keys(validator).length !== 1 || !isObject(validator.$jsonSchema)) return null;

  const rules: FieldRule[] = [];
  const walk = (node: EJsonObject, prefix: string): boolean => {
    if (Object.keys(node).some((key) => !KNOWN.has(key))) return false;
    const required = Array.isArray(node.required) ? node.required.map(String) : [];
    const properties = isObject(node.properties) ? node.properties : {};

    for (const [name, child] of Object.entries(properties)) {
      // Anything the rows can't show, such as oneOf, keeps the whole validator as text.
      if (!isObject(child) || Object.keys(child).some((key) => !KNOWN.has(key))) return false;
      const field = prefix ? `${prefix}.${name}` : name;
      const types =
        child.bsonType === undefined
          ? []
          : Array.isArray(child.bsonType)
            ? child.bsonType.map(String)
            : [String(child.bsonType)];
      const nested = isObject(child.properties);
      // A plain object holding only other rules needs no rule of its own.
      const ownRule =
        !nested ||
        required.includes(name) ||
        Object.keys(child).some((key) => !["properties", "required", "bsonType"].includes(key)) ||
        types.join() !== "object";
      if (ownRule) {
        if (!Array.isArray(child.enum ?? [])) return false;
        rules.push({
          ...newRule(field),
          required: required.includes(name),
          types,
          minimum: text(child.minimum),
          maximum: text(child.maximum),
          minLength: text(child.minLength),
          maxLength: text(child.maxLength),
          pattern: typeof child.pattern === "string" ? child.pattern : "",
          allowed: Array.isArray(child.enum) ? child.enum.map((item) => text(item)).join("\n") : "",
          description: typeof child.description === "string" ? child.description : "",
        });
      }
      if (nested && !walk(child, field)) return false;
    }
    // Required fields without properties of their own.
    for (const name of required) {
      if (!(name in properties)) rules.push({ ...newRule(prefix ? `${prefix}.${name}` : name), required: true });
    }
    return true;
  };

  return walk(validator.$jsonSchema, "") ? rules : null;
}

// Rules proposed from what the documents hold: each top-level field with the types it has, required
// when every document has it.
export function suggestRules(schema: CollectionSchema): FieldRule[] {
  return schema.fields
    .filter((field) => field.depth === 0 && field.path !== "_id")
    .map((field) => ({
      ...newRule(field.path),
      required: field.documents === schema.documents,
      types: field.types.map(([name]) => name).filter((name) => (BSON_TYPES as readonly string[]).includes(name)),
    }));
}

export const LEVELS = [
  { value: "strict", label: "Every insert and update" },
  { value: "moderate", label: "Only documents that already pass" },
  { value: "off", label: "Off" },
] as const;

export const ACTIONS = [
  { value: "error", label: "Refuse the write" },
  { value: "warn", label: "Allow it and log a warning" },
] as const;
