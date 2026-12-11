import type { Change } from "../../services/mongoApiService";
import { LOCALE } from "../../lib/format";

// What a change did, in a few words: "Changed status", "Deleted the document".
export function describeChange(change: Pick<Change, "kind" | "path" | "to">): string {
  // A bulk change keeps its own description, e.g. "Set status in 120 documents".
  if (change.kind === "bulkChange") return change.path ?? "Changed documents";

  const path = change.path ?? "";

  switch (change.kind) {
    case "setValue":
      return `Changed ${path}`;
    case "removeField":
      return `Removed ${path}`;
    case "addField":
      return `Added ${path}`;
    case "renameField":
      return `Renamed ${path} to ${change.to?.split(".").pop() ?? "?"}`;
    case "replaceDocument":
      return "Edited the document";
    case "insertDocument":
      return "Inserted the document";
    case "deleteDocument":
      return "Deleted the document";
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// "just now", "5 min ago", "3 h ago", "2 days ago", then the date.
export function formatAgo(at: number, now = Date.now()): string {
  const elapsed = Math.max(now - at, 0);

  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;
  if (elapsed < 7 * DAY) {
    const days = Math.floor(elapsed / DAY);
    return days === 1 ? "yesterday" : `${days} days ago`;
  }

  return new Date(at).toLocaleDateString(LOCALE, { dateStyle: "medium" });
}
