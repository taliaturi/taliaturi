import { classify } from "../../lib/ejson";
import type { EJson } from "../../services/mongoApiService";

// same: equal on both sides. changed: on both sides with different values. left/right: only on that side.
export type DiffStatus = "same" | "changed" | "left" | "right";

export interface DiffRow {
  // Dotted location, array indexes included, e.g. "lines.0.qty".
  path: string;
  // The last part of the path, shown indented by `depth`.
  key: string;
  depth: number;
  status: DiffStatus;
  // Absent on the side that lacks the field.
  left?: EJson;
  right?: EJson;
  // True for an object or array on both sides, whose fields follow as their own rows.
  container: boolean;
  // True when the two values have different BSON types, e.g. Int32 and Int64, which may look the same.
  typeChanged?: boolean;
}

export interface DiffSummary {
  changed: number;
  onlyLeft: number;
  onlyRight: number;
}

type Children = [string, EJson][];

// The fields of an object or the items of an array, or null for a single value.
function children(value: EJson): { kind: "object" | "array"; entries: Children } | null {
  const classified = classify(value);
  if (classified.kind === "object") return { kind: "object", entries: classified.entries };
  if (classified.kind === "array")
    return { kind: "array", entries: classified.items.map((item, index) => [String(index), item]) };
  return null;
}

// The BSON type name of a value, "Object" or "Array" for containers.
export function typeOf(value: EJson): string {
  const classified = classify(value);
  return classified.kind === "scalar" ? classified.type : classified.kind === "object" ? "Object" : "Array";
}

// Canonical Extended JSON carries the type, so equal text means equal value and type. Fields are
// compared one by one, so their order inside an object doesn't make two documents different.
const sameValue = (left: EJson, right: EJson) => JSON.stringify(left) === JSON.stringify(right);

// Aligns two documents field by field, recursing into objects and arrays present on both sides.
// Fields come in the left document's order, then those only on the right.
export function diffDocuments(left: { [key: string]: EJson }, right: { [key: string]: EJson }): DiffRow[] {
  const rows: DiffRow[] = [];

  const walk = (leftEntries: Children, rightEntries: Children, prefix: string, depth: number) => {
    const rightMap = new Map(rightEntries);
    const leftKeys = new Set(leftEntries.map(([key]) => key));
    const keys = [
      ...leftEntries.map(([key]) => key),
      ...rightEntries.map(([key]) => key).filter((key) => !leftKeys.has(key)),
    ];
    const leftMap = new Map(leftEntries);

    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key;
      const inLeft = leftMap.has(key);
      const inRight = rightMap.has(key);
      const leftValue = leftMap.get(key);
      const rightValue = rightMap.get(key);

      if (!inLeft || !inRight) {
        rows.push({
          path,
          key,
          depth,
          status: inLeft ? "left" : "right",
          left: leftValue,
          right: rightValue,
          container: false,
        });
        continue;
      }

      const leftChildren = children(leftValue as EJson);
      const rightChildren = children(rightValue as EJson);

      if (leftChildren && rightChildren && leftChildren.kind === rightChildren.kind) {
        const header =
          rows.push({ path, key, depth, status: "same", left: leftValue, right: rightValue, container: true }) - 1;
        const start = rows.length;
        walk(leftChildren.entries, rightChildren.entries, path, depth + 1);
        if (rows.slice(start).some((row) => row.status !== "same")) rows[header].status = "changed";
        continue;
      }

      const status = sameValue(leftValue as EJson, rightValue as EJson) ? "same" : "changed";
      const row: DiffRow = { path, key, depth, status, left: leftValue, right: rightValue, container: false };
      if (status === "changed" && typeOf(leftValue as EJson) !== typeOf(rightValue as EJson)) row.typeChanged = true;
      rows.push(row);
    }
  };

  walk(Object.entries(left), Object.entries(right), "", 0);
  return rows;
}

// Counts the differences, leaving out containers, which only differ through their fields.
export function summarize(rows: DiffRow[]): DiffSummary {
  const leaves = rows.filter((row) => !row.container);

  return {
    changed: leaves.filter((row) => row.status === "changed").length,
    onlyLeft: leaves.filter((row) => row.status === "left").length,
    onlyRight: leaves.filter((row) => row.status === "right").length,
  };
}

// The rows that differ, with the containers leading to them so that their place stays readable.
export function differencesOnly(rows: DiffRow[]): DiffRow[] {
  return rows.filter((row) => row.status !== "same");
}
