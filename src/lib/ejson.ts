import type { EJson } from "../services/mongoApiService";

export type Tone = "string" | "number" | "keyword" | "special";

export type Classified =
  | { kind: "object"; entries: [string, EJson][] }
  | { kind: "array"; items: EJson[] }
  // `type` is the BSON type name, `text` how the value is displayed.
  | { kind: "scalar"; type: string; text: string; tone: Tone };

type EJsonObject = { [key: string]: EJson };

const scalar = (type: string, text: string, tone: Tone): Classified => ({ kind: "scalar", type, text, tone });

const isObject = (value: EJson | undefined): value is EJsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function formatDate(value: EJson): string {
  // Canonical form carries milliseconds as $numberLong, relaxed form an ISO string.
  if (typeof value === "string") {
    return value;
  }

  const millis = isObject(value) ? Number(value.$numberLong) : Number.NaN;
  const date = new Date(millis);

  return Number.isNaN(date.getTime()) ? `Date(${isObject(value) ? String(value.$numberLong) : "?"})` : date.toISOString();
}

function formatBinary(value: EJson): Classified {
  const base64 = isObject(value) && typeof value.base64 === "string" ? value.base64 : "";
  const subType = isObject(value) && typeof value.subType === "string" ? value.subType.padStart(2, "0") : "00";
  let bytes: number[] = [];

  try {
    bytes = Array.from(atob(base64), (char) => char.charCodeAt(0));
  } catch {
    // Not valid base64: fall through and report it as empty binary data.
  }

  if ((subType === "04" || subType === "03") && bytes.length === 16) {
    const hex = bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const uuid = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
    return scalar(subType === "04" ? "UUID" : "Legacy UUID", uuid, "special");
  }

  return scalar("Binary", `${bytes.length} bytes, subtype ${subType}`, "special");
}

// Extended JSON wrappers, keyed by the "$" field that identifies them.
const WRAPPERS: Record<string, (value: EJson, object: EJsonObject) => Classified> = {
  $oid: (value) => scalar("ObjectId", String(value), "special"),
  $date: (value) => scalar("Date", formatDate(value), "special"),
  $numberInt: (value) => scalar("Int32", String(value), "number"),
  $numberLong: (value) => scalar("Int64", String(value), "number"),
  $numberDouble: (value) => scalar("Double", String(value), "number"),
  $numberDecimal: (value) => scalar("Decimal128", String(value), "number"),
  $binary: (value) => formatBinary(value),
  $uuid: (value) => scalar("UUID", String(value), "special"),
  $regularExpression: (value) =>
    scalar(
      "Regex",
      isObject(value) ? `/${String(value.pattern)}/${String(value.options)}` : JSON.stringify(value),
      "special",
    ),
  $timestamp: (value) =>
    scalar(
      "Timestamp",
      isObject(value) ? `t: ${JSON.stringify(value.t)}, i: ${JSON.stringify(value.i)}` : JSON.stringify(value),
      "special",
    ),
  $code: (value, object) =>
    scalar("$scope" in object ? "Code with scope" : "Code", String(value), "special"),
  $symbol: (value) => scalar("Symbol", String(value), "string"),
  $minKey: () => scalar("MinKey", "MinKey", "keyword"),
  $maxKey: () => scalar("MaxKey", "MaxKey", "keyword"),
  $undefined: () => scalar("Undefined", "undefined", "keyword"),
  $dbPointer: (value) => scalar("DBPointer", JSON.stringify(value), "special"),
};

export function classify(value: EJson): Classified {
  if (value === null) return scalar("Null", "null", "keyword");
  if (typeof value === "string") return scalar("String", value, "string");
  if (typeof value === "boolean") return scalar("Boolean", String(value), "keyword");
  if (typeof value === "number") return scalar("Number", String(value), "number");
  if (Array.isArray(value)) return { kind: "array", items: value };

  const keys = Object.keys(value);
  const wrapper = keys.length > 0 && keys.length <= 2 ? WRAPPERS[keys[0]] : undefined;

  if (wrapper && (keys.length === 1 || keys[1] === "$scope")) {
    return wrapper(value[keys[0]], value);
  }

  return { kind: "object", entries: Object.entries(value) };
}

export function summarize(classified: Classified): string {
  if (classified.kind === "object") {
    const count = classified.entries.length;
    return `{ ${count} ${count === 1 ? "field" : "fields"} }`;
  }

  if (classified.kind === "array") {
    const count = classified.items.length;
    return `[ ${count} ${count === 1 ? "item" : "items"} ]`;
  }

  return classified.text;
}

export const TONE_CLASS: Record<Tone, string> = {
  string: "text-syn-string",
  number: "text-syn-number",
  keyword: "text-syn-keyword",
  special: "text-syn-special",
};
