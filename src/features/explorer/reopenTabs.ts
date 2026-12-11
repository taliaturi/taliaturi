import { useEffect, useRef, useSyncExternalStore } from "react";
import { readStored, writeStored } from "../../lib/storage";
import {
  isTool,
  SHELL_TYPE,
  shellKey,
  tabKey,
  toolKey,
  TOOL_TYPE,
  type CollectionTab,
  type Explorer,
  type Tool,
} from "./useExplorer";

// Whether the tabs open when the application closes are opened again when it starts. Off unless chosen.
const SETTING_KEY = "taliaturi.reopenTabs";
const TABS_KEY = "taliaturi.openTabs";

export interface SavedTab {
  connectionId: string;
  database: string;
  // null for a shell or a tool.
  collection: string | null;
  tool?: Tool;
  title?: string;
  active: boolean;
}

const listeners = new Set<() => void>();
let enabled = readStored(SETTING_KEY) === "true";

export function setReopenTabs(next: boolean): void {
  enabled = next;
  writeStored(SETTING_KEY, String(next));
  // Turned off, the tabs are forgotten.
  if (!next) writeStored(TABS_KEY, "[]");
  listeners.forEach((listener) => listener());
}

export function useReopenTabsSetting(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => enabled,
  );
}

// The tabs as they are kept: where each is, never what it shows, so no filter comes back.
export function savedTabs(tabs: CollectionTab[], activeId: string | null): SavedTab[] {
  const keyOf = (tab: CollectionTab) =>
    tab.tool
      ? toolKey(tab.connectionId, tab.database, tab.tool)
      : tab.collection.type === SHELL_TYPE
        ? shellKey(tab.connectionId, tab.database)
        : tabKey(tab.connectionId, tab.database, tab.collection.name);
  const active = tabs.find((tab) => tab.id === activeId);
  const activeKey = active ? keyOf(active) : null;
  const seen = new Set<string>();

  return tabs.flatMap((tab) => {
    // Copies of a tab come back as one.
    const key = keyOf(tab);
    if (seen.has(key)) return [];
    seen.add(key);

    return [
      {
        connectionId: tab.connectionId,
        database: tab.database,
        collection: tab.collection.type === SHELL_TYPE || tab.collection.type === TOOL_TYPE ? null : tab.collection.name,
        ...(tab.tool ? { tool: tab.tool } : {}),
        ...(tab.title ? { title: tab.title } : {}),
        active: key === activeKey,
      },
    ];
  });
}

export function parseSavedTabs(text: string | null): SavedTab[] {
  try {
    const value: unknown = JSON.parse(text ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter(
      (tab): tab is SavedTab =>
        typeof tab === "object" &&
        tab !== null &&
        typeof tab.connectionId === "string" &&
        typeof tab.database === "string" &&
        (tab.collection === null || typeof tab.collection === "string") &&
        (tab.tool === undefined || isTool(tab.tool)),
    );
  } catch {
    return [];
  }
}

// Keeps the open tabs while the setting is on, and opens the kept ones once when the application starts,
// connecting to their connections; a collection that no longer exists is left out.
export function useReopenTabs(explorer: Explorer) {
  const on = useReopenTabsSetting();
  const restored = useRef(false);
  const { tabs, activeTabId, connections } = explorer;
  const explorerRef = useRef(explorer);
  explorerRef.current = explorer;

  useEffect(() => {
    // Not before the kept tabs had their chance to open, or an empty start would forget them.
    if (on && restored.current) writeStored(TABS_KEY, JSON.stringify(savedTabs(tabs, activeTabId)));
  }, [on, tabs, activeTabId]);

  useEffect(() => {
    if (restored.current || connections.length === 0) return;
    restored.current = true;
    if (!enabled) return;

    const known = new Set(connections.map((connection) => connection.id));
    const kept = parseSavedTabs(readStored(TABS_KEY)).filter((tab) => known.has(tab.connectionId));

    void (async () => {
      let active: string | null = null;

      for (const tab of kept) {
        const current = explorerRef.current;
        if (!(await current.ensureConnected(tab.connectionId))) continue;

        let id: string;
        if (tab.tool) {
          current.openTool(tab.connectionId, tab.database, tab.tool);
          id = toolKey(tab.connectionId, tab.database, tab.tool);
        } else if (tab.collection === null) {
          current.openShell(tab.connectionId, tab.database);
          id = shellKey(tab.connectionId, tab.database);
        } else {
          const collections = await current.loadCollections(tab.connectionId, tab.database);
          const collection = collections?.find((candidate) => candidate.name === tab.collection);
          if (!collection) continue;
          current.openCollection(tab.connectionId, tab.database, collection);
          id = tabKey(tab.connectionId, tab.database, collection.name);
        }

        if (tab.title) current.renameTab(id, tab.title);
        if (tab.active) active = id;
      }

      if (active) explorerRef.current.activateTab(active);
    })();
  }, [connections]);
}
