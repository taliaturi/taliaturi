import type { EJson } from "../../services/mongoApiService";
import { formatShell } from "../../lib/shellSyntax";

// The changes a collection's change stream reports, as the list shows them.

export interface Change {
  watchId: string;
  operation: string;
  at: number | null;
  documentKey: EJson | null;
  fullDocument: EJson | null;
  updatedFields: EJson | null;
  removedFields: string[];
}

export const OPERATIONS = [
  { id: "insert", label: "Inserts" },
  { id: "update", label: "Updates" },
  { id: "replace", label: "Replaces" },
  { id: "delete", label: "Deletes" },
] as const;

// The newest first, at most `limit`.
export const KEPT = 500;
export const withChange = (changes: Change[], change: Change, limit = KEPT) => [change, ...changes].slice(0, limit);

type EJsonObject = { [key: string]: EJson };
const isObject = (value: EJson | null): value is EJsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The changed document's _id, as the shell writes it; other keys of a sharded collection follow it.
export function keyText(change: Change): string {
  if (!isObject(change.documentKey)) return "";
  const { _id, ...rest } = change.documentKey;
  const id = _id === undefined ? "" : formatShell(_id);
  return Object.keys(rest).length > 0 ? `${id} (${formatShell(rest)})` : id;
}

// What an update did, field by field: "status: "paid"", "draft removed".
export function describeUpdate(change: Change): string[] {
  const set = isObject(change.updatedFields)
    ? Object.entries(change.updatedFields).map(([field, value]) => `${field}: ${formatShell(value)}`)
    : [];
  return [...set, ...change.removedFields.map((field) => `${field} removed`)];
}

// Counts by operation, for the summary above the list.
export function countByOperation(changes: Change[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const change of changes) counts[change.operation] = (counts[change.operation] ?? 0) + 1;
  return counts;
}

// Whether a change reaches the end of the stream: the collection went or the stream can't go on.
export const ends = (change: Change) => ["drop", "rename", "dropDatabase", "invalidate"].includes(change.operation);
