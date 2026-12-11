import { useContext, useEffect, useSyncExternalStore } from "react";
import { TabIdContext } from "./commands";

// What a tab says about itself in the status bar: what it shows and when it was read.
export interface TabStatus {
  // "1–20 of 1,234"
  shown: string;
  readAt: number;
}

const statuses = new Map<string, TabStatus>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

// Sets the status of the tab the view is in, while `status` isn't null.
export function useReportTabStatus(status: TabStatus | null) {
  const tabId = useContext(TabIdContext);
  const shown = status?.shown;
  const readAt = status?.readAt;

  useEffect(() => {
    if (!tabId) return;
    if (shown === undefined || readAt === undefined) statuses.delete(tabId);
    else statuses.set(tabId, { shown, readAt });
    notify();
  }, [tabId, shown, readAt]);

  useEffect(
    () => () => {
      if (tabId && statuses.delete(tabId)) notify();
    },
    [tabId],
  );
}

let version = 0;
listeners.add(() => version++);

export function useTabStatus(tabId: string | null): TabStatus | null {
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version,
  );
  return tabId ? (statuses.get(tabId) ?? null) : null;
}
