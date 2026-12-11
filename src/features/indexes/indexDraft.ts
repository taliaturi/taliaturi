import type { IndexKey, IndexKind, NewIndex } from "../../services/mongoApiService";

export const KIND_LABEL: Record<IndexKind, string> = {
  asc: "Ascending",
  desc: "Descending",
  text: "Text",
  "2dsphere": "2dsphere",
  hashed: "Hashed",
};

export const TTL_UNITS = { seconds: 1, minutes: 60, hours: 3600, days: 86400 } as const;
export type TtlUnit = keyof typeof TTL_UNITS;

// The create-index form as the user is filling it in.
export interface IndexDraft {
  keys: { field: string; kind: IndexKind }[];
  name: string;
  unique: boolean;
  sparse: boolean;
  ttl: boolean;
  ttlAmount: string;
  ttlUnit: TtlUnit;
  partialFilter: string;
}

export const EMPTY_DRAFT: IndexDraft = {
  keys: [{ field: "", kind: "asc" }],
  name: "",
  unique: false,
  sparse: false,
  ttl: false,
  ttlAmount: "1",
  ttlUnit: "days",
  partialFilter: "",
};

const usedKeys = (draft: IndexDraft): IndexKey[] =>
  draft.keys.map((key) => ({ ...key, field: key.field.trim() })).filter((key) => key.field !== "");

// The name MongoDB gives an index by default, e.g. "status_1_total_-1".
export function defaultIndexName(keys: IndexKey[]): string {
  return keys
    .map((key) => `${key.field}_${key.kind === "asc" ? "1" : key.kind === "desc" ? "-1" : key.kind}`)
    .join("_");
}

export const draftDefaultName = (draft: IndexDraft) => defaultIndexName(usedKeys(draft));

function ttlSeconds(draft: IndexDraft): number | null {
  const amount = Number(draft.ttlAmount);
  return /^\d+$/.test(draft.ttlAmount.trim()) && Number.isSafeInteger(amount) ? amount * TTL_UNITS[draft.ttlUnit] : null;
}

// Explains what stops the draft from being created, or returns null when it is ready.
export function draftProblem(draft: IndexDraft): string | null {
  const keys = usedKeys(draft);
  const kinds = keys.map((key) => key.kind);

  if (keys.length === 0) return "Choose at least one field";
  if (keys.some((key) => key.field.startsWith("$"))) return "A field name can't start with $";

  const duplicate = keys.find((key, index) => keys.findIndex((other) => other.field === key.field) !== index);
  if (duplicate) return `The field "${duplicate.field}" is listed twice`;

  if (draft.unique && kinds.includes("hashed")) return "A hashed index can't be unique";

  if (draft.ttl) {
    if (keys.length !== 1 || !["asc", "desc"].includes(kinds[0])) {
      return "Automatic expiry needs an index on a single ascending or descending date field";
    }

    if (ttlSeconds(draft) === null) return "Enter the expiry time as a whole number";
  }

  if (draft.partialFilter.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(draft.partialFilter);

      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return "The partial filter must be a JSON object: { … }";
      }
    } catch {
      return 'The partial filter is not valid JSON, e.g. { "status": "active" }';
    }

    // The server refuses the two together: the filter already decides which documents are indexed.
    if (draft.sparse) return "An index can't be both sparse and partial. Turn off sparse, or remove the filter.";
  }

  return null;
}

// Call only for a draft without problems.
export function toNewIndex(draft: IndexDraft): NewIndex {
  return {
    keys: usedKeys(draft),
    name: draft.name.trim() || null,
    unique: draft.unique,
    sparse: draft.sparse,
    ttlSeconds: draft.ttl ? ttlSeconds(draft) : null,
    partialFilter: draft.partialFilter.trim() || null,
  };
}

// Compact form of a duration, e.g. 90 -> "90 seconds", 86400 -> "1 day".
export function formatDuration(seconds: number): string {
  for (const [unit, size] of [
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
  ] as const) {
    if (seconds >= size && seconds % size === 0) {
      const amount = seconds / size;
      return `${amount} ${unit}${amount === 1 ? "" : "s"}`;
    }
  }

  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}
