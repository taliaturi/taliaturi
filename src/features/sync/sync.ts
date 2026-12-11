import type { SyncProgress } from "../../services/mongoApiService";
import { LOCALE } from "../../lib/format";

export interface Place {
  connectionId: string;
  database: string;
  collection: string;
}

export const plural = (count: number, noun: string, many = `${noun}s`) =>
  `${count.toLocaleString(LOCALE)} ${count === 1 ? noun : many}`;

// "sku, shop.id" -> ["sku", "shop.id"], without empty or repeated entries.
export function fieldList(text: string): string[] {
  return [
    ...new Set(
      text
        .split(",")
        .map((field) => field.trim())
        .filter(Boolean),
    ),
  ];
}

// What the comparison is doing, in words.
export function describeProgress(progress: SyncProgress | null, applying: boolean): string {
  if (!progress) return "Starting…";

  const share = progress.total > 0 ? ` ${progress.done.toLocaleString(LOCALE)} of ${progress.total.toLocaleString(LOCALE)}` : "";

  switch (progress.phase) {
    case "target":
      return `Reading the target…${share}`;
    case "source":
      return `${applying ? "Comparing and writing" : "Comparing"}…${share}`;
    case "delete":
      return `Deleting what only the target has…${share}`;
  }
}
