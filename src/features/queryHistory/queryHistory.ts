import { mongoApiService } from "../../services/mongoApiService";
import { describeState, parseState, type FilterState } from "../documents/savedFilters";
import { LOCALE } from "../../lib/format";

// Every query run, across connections and collections: filters of the documents, pipelines, and
// statements of the shell. Kept by the backend, newest first, the same query only once.

export type QueryKind = "filter" | "json" | "pipeline" | "mongosh" | "sql";

export const KIND_LABELS: Record<QueryKind, string> = {
  filter: "Filter",
  json: "Filter",
  pipeline: "Pipeline",
  mongosh: "Shell",
  sql: "SQL",
};

export interface QueryEntry {
  id: string;
  // The same query has the same key, so that running it again moves it up.
  key: string;
  at: number;
  connectionId: string;
  database: string;
  // None for a statement of the shell.
  collection: string | null;
  kind: QueryKind;
  // As shown: the filter in words, the pipeline or the statement.
  text: string;
  // For filters: the chips to put back, and the filter and sort as Extended JSON.
  state?: FilterState;
  filter?: string;
  sort?: string;
}

type Source =
  | { kind: "filter"; state: FilterState; filter: string; sort: string }
  | { kind: "json"; filter: string; sort: string }
  | { kind: "pipeline"; text: string }
  | { kind: "mongosh" | "sql"; text: string };

export function makeEntry(
  where: { connectionId: string; database: string; collection: string | null },
  source: Source,
  at = Date.now(),
): QueryEntry {
  const text =
    source.kind === "filter"
      ? describeState(source.state)
      : source.kind === "json"
        ? [source.filter || "{}", source.sort && `sort ${source.sort}`].filter(Boolean).join("  ")
        : source.text.trim();
  const query = "filter" in source ? `${source.filter}\0${source.sort}` : text;
  // A filter is the same query whether it came from chips or from JSON.
  const family = source.kind === "json" ? "filter" : source.kind;

  return {
    id: crypto.randomUUID(),
    key: [where.connectionId, where.database, where.collection ?? "", family, query].join("\0"),
    at,
    ...where,
    ...source,
    text,
  };
}

// Remembers a query; the history is a convenience, so a failure to write it is not shown.
export function rememberQuery(entry: QueryEntry) {
  void mongoApiService.recordQuery(entry).catch(() => undefined);
}

const KINDS = new Set<string>(Object.keys(KIND_LABELS));

// The entries of the history file that are whole, and nothing else.
export function parseQueryHistory(value: unknown): QueryEntry[] {
  if (!Array.isArray(value)) return [];

  return value.flatMap((item): QueryEntry[] => {
    if (typeof item !== "object" || item === null) return [];
    const entry = item as Record<string, unknown>;
    const text = (name: string) => typeof entry[name] === "string";
    if (!text("id") || !text("key") || !text("connectionId") || !text("database") || !text("text")) return [];
    if (typeof entry.at !== "number" || !KINDS.has(String(entry.kind))) return [];
    if (entry.collection !== null && typeof entry.collection !== "string") return [];

    const state = entry.kind === "filter" ? parseState(entry.state) : undefined;
    if (entry.kind === "filter" && !state) return [];
    return [{ ...(entry as unknown as QueryEntry), state: state ?? undefined }];
  });
}

export interface HistoryFilter {
  search: string;
  kind: "all" | "filter" | "pipeline" | "shell";
  connectionId: string | null;
}

export function filterHistory(entries: QueryEntry[], { search, kind, connectionId }: HistoryFilter): QueryEntry[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);

  return entries.filter((entry) => {
    if (connectionId && entry.connectionId !== connectionId) return false;
    if (kind === "filter" && entry.kind !== "filter" && entry.kind !== "json") return false;
    if (kind === "pipeline" && entry.kind !== "pipeline") return false;
    if (kind === "shell" && entry.kind !== "mongosh" && entry.kind !== "sql") return false;

    const haystack = [entry.text, entry.filter, entry.sort, entry.database, entry.collection]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

const dayStart = (time: number) => {
  const date = new Date(time);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
};

// Entries under "Today", "Yesterday" or their date, in the order given.
export function byDay(entries: QueryEntry[], now = Date.now()): { label: string; entries: QueryEntry[] }[] {
  const today = dayStart(now);
  const groups: { label: string; entries: QueryEntry[] }[] = [];

  for (const entry of entries) {
    const day = dayStart(entry.at);
    const label =
      day === today
        ? "Today"
        : today - day <= 26 * 3600 * 1000 && today - day > 0
          ? "Yesterday"
          : new Date(entry.at).toLocaleDateString(LOCALE, {
              day: "numeric",
              month: "short",
              year: new Date(entry.at).getFullYear() === new Date(now).getFullYear() ? undefined : "numeric",
            });
    const last = groups[groups.length - 1];
    if (last?.label === label) last.entries.push(entry);
    else groups.push({ label, entries: [entry] });
  }

  return groups;
}

const collectionText = (name: string) =>
  /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(name) ? `db.${name}` : `db.getCollection(${JSON.stringify(name)})`;

// What Copy puts on the clipboard: the query as a statement of the shell, or the SQL as typed.
export function copyText(entry: QueryEntry): string {
  const on = collectionText(entry.collection ?? "");
  switch (entry.kind) {
    case "filter":
    case "json":
      return `${on}.find(${entry.filter || "{}"})${entry.sort ? `.sort(${entry.sort})` : ""}`;
    case "pipeline":
      return `${on}.aggregate(${entry.text})`;
    default:
      return entry.text;
  }
}
