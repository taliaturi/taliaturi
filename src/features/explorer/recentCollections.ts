import { useSyncExternalStore } from "react";
import { readStored, writeStored } from "../../lib/storage";

// The collections opened last, newest first, offered on the start screen. Only where they are: never
// what was filtered in them.
export interface RecentCollection {
  connectionId: string;
  database: string;
  collection: string;
  openedAt: number;
}

const STORAGE_KEY = "taliaturi.recentCollections";
const KEPT = 8;
const listeners = new Set<() => void>();

function read(): RecentCollection[] {
  try {
    const value: unknown = JSON.parse(readStored(STORAGE_KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter(
          (entry): entry is RecentCollection =>
            typeof entry === "object" &&
            entry !== null &&
            typeof entry.connectionId === "string" &&
            typeof entry.database === "string" &&
            typeof entry.collection === "string" &&
            typeof entry.openedAt === "number",
        )
      : [];
  } catch {
    return [];
  }
}

let recent = read();

// The list with this collection first, each collection once, the oldest dropped past the limit.
export function withRecent(list: RecentCollection[], entry: RecentCollection): RecentCollection[] {
  const others = list.filter(
    (other) =>
      !(
        other.connectionId === entry.connectionId &&
        other.database === entry.database &&
        other.collection === entry.collection
      ),
  );
  return [entry, ...others].slice(0, KEPT);
}

export function rememberCollection(connectionId: string, database: string, collection: string): void {
  recent = withRecent(recent, { connectionId, database, collection, openedAt: Date.now() });
  writeStored(STORAGE_KEY, JSON.stringify(recent));
  listeners.forEach((listener) => listener());
}

export function useRecentCollections(): RecentCollection[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => recent,
  );
}
