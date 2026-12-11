import { useSyncExternalStore } from "react";
import { readStored, writeStored } from "./storage";

// How tightly documents are listed: with room between lines, or compact to see more at once.
export type Density = "comfortable" | "compact";

const STORAGE_KEY = "taliaturi.density";
const listeners = new Set<() => void>();
let density: Density = readStored(STORAGE_KEY) === "compact" ? "compact" : "comfortable";

export function setDensity(next: Density): void {
  density = next;
  writeStored(STORAGE_KEY, next);
  listeners.forEach((listener) => listener());
}

export function useDensity(): Density {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => density,
  );
}
