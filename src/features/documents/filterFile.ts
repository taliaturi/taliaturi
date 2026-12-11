import { parseState, saveFilter, type FilterState, type SavedFilter } from "./savedFilters";

// Saved filters written to a file, to hand them to a team. Connections are left out: each person
// has their own, with their own ids and credentials, so a filter is placed by database and collection.

export const FILTER_FILE_FORMAT = "taliaturi.savedFilters";
const VERSION = 1;

export interface SharedFilter {
  database: string;
  collection: string;
  name: string;
  state: FilterState;
}

export interface FilterFile {
  format: typeof FILTER_FILE_FORMAT;
  version: number;
  exportedAt: string;
  filters: SharedFilter[];
}

export function buildFilterFile(filters: SharedFilter[], now = new Date()): FilterFile {
  return { format: FILTER_FILE_FORMAT, version: VERSION, exportedAt: now.toISOString(), filters };
}

export type ParsedFilterFile = { ok: true; filters: SharedFilter[]; skipped: number } | { ok: false; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Reads a file written by buildFilterFile. Filters that don't have the expected shape are counted and left out.
export function parseFilterFile(text: string): ParsedFilterFile {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: "The file is not JSON." };
  }

  if (!isRecord(value) || value.format !== FILTER_FILE_FORMAT || !Array.isArray(value.filters)) {
    return { ok: false, error: "The file doesn't hold saved filters exported from Taliaturi." };
  }

  if (typeof value.version !== "number" || value.version > VERSION) {
    return {
      ok: false,
      error: "The file comes from a newer version of Taliaturi. Update it to import these filters.",
    };
  }

  const filters: SharedFilter[] = [];
  let skipped = 0;

  for (const entry of value.filters) {
    const state = isRecord(entry) ? parseState(entry.state) : null;
    const valid =
      state &&
      isRecord(entry) &&
      typeof entry.database === "string" &&
      entry.database !== "" &&
      typeof entry.collection === "string" &&
      entry.collection !== "" &&
      typeof entry.name === "string" &&
      entry.name.trim() !== "";

    if (valid)
      filters.push({
        database: entry.database as string,
        collection: entry.collection as string,
        name: (entry.name as string).trim(),
        state,
      });
    else skipped += 1;
  }

  return { ok: true, filters, skipped };
}

// Adds imported filters to a collection's, replacing those with the same name.
export function mergeFilters(
  saved: SavedFilter[],
  incoming: { name: string; state: FilterState }[],
): { saved: SavedFilter[]; added: number; replaced: number } {
  let result = saved;
  let added = 0;
  let replaced = 0;

  for (const filter of incoming) {
    const exists = result.some((other) => other.name.toLowerCase() === filter.name.toLowerCase());
    result = saveFilter(result, filter.name, filter.state);

    if (exists) replaced += 1;
    else added += 1;
  }

  return { saved: result, added, replaced };
}

// "database.collection" -> its filters, keeping the order of the file.
export function groupByCollection(filters: SharedFilter[]): Map<string, SharedFilter[]> {
  const groups = new Map<string, SharedFilter[]>();

  for (const filter of filters) {
    const key = `${filter.database}.${filter.collection}`;
    groups.set(key, [...(groups.get(key) ?? []), filter]);
  }

  return groups;
}

// A file name for the export, e.g. "shop.orders filters.json".
export function exportFileName(scope: string): string {
  return `${scope.replace(/[\\/:*?"<>|]/g, "_")} filters.json`;
}
