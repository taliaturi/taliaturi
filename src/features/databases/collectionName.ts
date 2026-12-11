// Explains why `name` can't be used for a new collection, or returns null when it can.
// `existing` holds the names of the collections already in the database.
export function collectionNameProblem(name: string, existing: string[]): string | null {
  const trimmed = name.trim();

  if (trimmed === "") return "Enter a collection name";
  if (trimmed.includes("$")) return 'A collection name can\'t contain "$"';
  if (trimmed.startsWith("system.")) return 'Names starting with "system." are reserved for the server';
  if (existing.includes(trimmed)) return `A collection named "${trimmed}" already exists`;

  return null;
}

// The limits of a capped collection, as the server takes them.
export interface CappedLimits {
  sizeBytes: number;
  maxDocuments: number | null;
}

export type ParsedLimits = { ok: true; value: CappedLimits } | { ok: false; error: string };

const BYTES_PER_MB = 1024 * 1024;

// Reads the limits typed for a capped collection: a size in megabytes and an optional number of documents.
export function cappedLimits(sizeMb: string, maxDocuments: string): ParsedLimits {
  const size = Number(sizeMb.trim().replace(",", "."));

  if (sizeMb.trim() === "" || !Number.isFinite(size) || size <= 0) {
    return { ok: false, error: "Enter the maximum size in megabytes, greater than zero" };
  }

  const max = maxDocuments.trim();

  if (max !== "" && (!/^\d+$/.test(max) || Number(max) <= 0)) {
    return { ok: false, error: "The maximum number of documents must be a whole number greater than zero" };
  }

  return {
    ok: true,
    value: { sizeBytes: Math.round(size * BYTES_PER_MB), maxDocuments: max === "" ? null : Number(max) },
  };
}
