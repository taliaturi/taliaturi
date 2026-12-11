import type { ServerOperation } from "../../services/mongoApiService";

// "shop.orders" -> ["shop", "orders"]; a command's namespace ends in "$cmd", which names no collection.
function place(ns: string): { database: string; collection: string | null } {
  const dot = ns.indexOf(".");
  if (dot < 0) return { database: ns, collection: null };

  const collection = ns.slice(dot + 1);
  return { database: ns.slice(0, dot), collection: collection === "$cmd" || collection === "" ? null : collection };
}

// What an operation does, in words, e.g. "Reading orders" or "Building an index on people: 45%".
export function describeOperation(operation: ServerOperation): string {
  const { database, collection } = place(operation.ns);
  const target = collection ?? database;
  const name = operation.commandName ?? "";

  if (operation.internal && !name && operation.op === "none") {
    return `${operation.description ?? "Work"} (MongoDB's own)`;
  }

  const percent =
    operation.progress && operation.progress.total > 0
      ? `: ${Math.floor((operation.progress.done / operation.progress.total) * 100)}%`
      : "";

  switch (name || operation.op) {
    case "find":
    case "query":
      return `Reading ${target}`;
    case "aggregate":
      return collection ? `Running a pipeline on ${collection}` : `Running a pipeline on ${database}`;
    case "count":
      return `Counting the documents of ${target}`;
    case "distinct":
      return `Listing the values of a field of ${target}`;
    case "getMore":
    case "getmore":
      return `Reading more results from ${target}`;
    case "insert":
      return `Adding documents to ${target}`;
    case "update":
    case "findAndModify":
      return `Changing documents in ${target}`;
    case "delete":
    case "remove":
      return `Deleting documents from ${target}`;
    case "createIndexes":
      return `Building an index on ${target}${percent}`;
    case "dropIndexes":
      return `Dropping an index of ${target}`;
    case "drop":
      return `Deleting the collection ${target}`;
    case "dropDatabase":
      return `Deleting the database ${database}`;
    case "create":
      return `Creating ${target}`;
    case "collMod":
      return `Changing the options of ${target}`;
    case "renameCollection":
      return `Renaming ${target}`;
    case "validate":
      return `Checking ${target} for damage${percent}`;
    case "compact":
      return `Compacting ${target}`;
    case "explain":
      return `Explaining a query on ${target}`;
    default:
      return `Running ${name || operation.op} on ${target || "the server"}${percent}`;
  }
}

// What is worth knowing about how it runs, one note each.
export function operationNotes(operation: ServerOperation): { text: string; warning: boolean }[] {
  const notes: { text: string; warning: boolean }[] = [];
  const plan = operation.planSummary;

  if (plan?.startsWith("COLLSCAN")) notes.push({ text: "Reads every document: no index serves it", warning: true });
  else if (plan?.startsWith("IXSCAN"))
    notes.push({ text: `Uses the index ${plan.slice("IXSCAN".length).trim()}`, warning: false });
  else if (plan) notes.push({ text: plan, warning: false });

  if (operation.waitingForLock) notes.push({ text: "Waiting for a lock held by another operation", warning: true });
  if (operation.killPending) notes.push({ text: "Stopping", warning: false });
  if (operation.message) notes.push({ text: operation.message, warning: false });

  return notes;
}

// Who runs it: the application's name, or where it connects from, and as which user.
export function operationSource(operation: ServerOperation): string {
  if (operation.internal) return "MongoDB itself";

  const who = operation.appName ?? operation.client ?? "an unknown client";
  return operation.user ? `${who}, as ${operation.user}` : who;
}

export function formatSeconds(seconds: number): string {
  if (seconds < 1) return "under a second";
  if (seconds < 60) return `${Math.floor(seconds)} s`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${Math.floor(seconds % 60)} s`;

  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// Kept or left out by the dialog's filters.
export function shown(operation: ServerOperation, includeInternal: boolean, minimumSeconds: number): boolean {
  return (includeInternal || !operation.internal) && operation.seconds >= minimumSeconds;
}
