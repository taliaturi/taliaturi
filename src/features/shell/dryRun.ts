import { useSyncExternalStore } from "react";
import { readStored, writeStored } from "../../lib/storage";
import type { EJson, WritePreview } from "../../services/mongoApiService";
import { changedPaths, type Doc } from "../timeline/timeline";
import { LOCALE } from "../../lib/format";

// Whether the shell shows what a write would do before running it. On unless turned off.
const SETTING_KEY = "taliaturi.previewWrites";
const listeners = new Set<() => void>();
let enabled = readStored(SETTING_KEY) !== "false";

export function setPreviewWrites(next: boolean): void {
  enabled = next;
  writeStored(SETTING_KEY, String(next));
  listeners.forEach((listener) => listener());
}

export function usePreviewWrites(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => enabled,
  );
}

export const previewWrites = () => enabled;

const count = (value: number, noun: string) => `${value.toLocaleString(LOCALE)} ${noun}${value === 1 ? "" : "s"}`;

// What a statement would do, in a sentence.
export function summary(preview: WritePreview): string {
  // "1,204 of 5,000 documents", or "2 documents" when the collection's size says nothing.
  const documents =
    preview.total > 0
      ? `${preview.count.toLocaleString(LOCALE)} of ${count(preview.total, "document")}`
      : count(preview.count, "document");
  switch (preview.action) {
    case "update":
    case "replace":
      if (preview.count === 0) {
        return preview.upsert
          ? "No document matches: one would be inserted."
          : "No document matches: nothing would change.";
      }
      return `Would ${preview.action === "update" ? "change" : "replace"} ${documents}.`;
    case "delete":
      return preview.count === 0 ? "No document matches: nothing would be deleted." : `Would delete ${documents}.`;
    case "insert":
      return `Would insert ${count(preview.count, "document")}.`;
    case "drop":
      return `Would drop the collection, with its ${count(preview.count, "document")} and its indexes.`;
    case "dropDatabase":
      return `Would drop the database, with its ${count(preview.count, "collection")}.`;
  }
}

const isDoc = (value: EJson | null): value is Doc =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// For each document shown, the fields that would change; an empty list for one already as it would be.
export function changesOf(preview: WritePreview): { id: EJson | undefined; paths: string[] }[] {
  return preview.samples.map(({ before, after }) => ({
    id: (isDoc(before) ? before._id : isDoc(after) ? after._id : undefined) as EJson | undefined,
    paths: isDoc(before) && isDoc(after) ? changedPaths(before, after) : [],
  }));
}

// A statement that deletes, or can't be undone and loses data, is run with a warning colour.
export const destructive = (preview: WritePreview) =>
  preview.action === "delete" || preview.action === "drop" || preview.action === "dropDatabase";
