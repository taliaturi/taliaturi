import { rememberCollection } from "./recentCollections";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "../../lib/format";
import type { FilterState } from "../documents/savedFilters";
import {
  mongoApiService,
  type CollectionInfo,
  type ConnectionSummary,
  type DatabaseInfo,
} from "../../services/mongoApiService";
import {
  closeOtherTabs as closeOthers,
  closeTabsToTheRight as closeToTheRight,
  duplicateTab as duplicate,
  isTabOf,
  renameTab as rename,
  retargetTabs,
} from "./tabActions";

export interface ConnectionNode {
  status: "disconnected" | "connecting" | "connected" | "error";
  expanded: boolean;
  // For production connections: whether writes were unlocked since it connected.
  writesUnlocked?: boolean;
  error?: string;
  databases: DatabaseInfo[];
}

export interface DatabaseNode {
  status: "idle" | "loading" | "loaded" | "error";
  expanded: boolean;
  error?: string;
  collections: CollectionInfo[];
}

// A filter to apply to a tab from outside it. The counter tells two requests for the same filter apart.
export interface FilterRequest {
  state: FilterState;
  nonce: number;
}

// A query from the history to put back in a tab: a JSON filter, a pipeline or a statement of the shell.
export type ReopenRequest =
  | { kind: "json"; filter: string; sort: string; nonce: number }
  | { kind: "pipeline"; text: string; nonce: number }
  | { kind: "shell"; language: "mongosh" | "sql"; text: string; nonce: number };

type ReopenWhat =
  | { kind: "json"; filter: string; sort: string }
  | { kind: "pipeline"; text: string }
  | { kind: "shell"; language: "mongosh" | "sql"; text: string };

export interface CollectionTab {
  id: string;
  connectionId: string;
  database: string;
  collection: CollectionInfo;
  filterRequest?: FilterRequest;
  reopen?: ReopenRequest;
  // A name given to the tab, shown instead of the collection's.
  title?: string;
  // For a tool's tab, which tool.
  tool?: Tool;
}

interface TabState {
  tabs: CollectionTab[];
  activeId: string | null;
}

export const EMPTY_CONNECTION: ConnectionNode = { status: "disconnected", expanded: false, databases: [] };
export const EMPTY_DATABASE: DatabaseNode = { status: "idle", expanded: false, collections: [] };

// Connection ids and database names never contain "/", so these keys are unambiguous.
export const databaseKey = (connectionId: string, database: string) => `${connectionId}/${database}`;
export const tabKey = (connectionId: string, database: string, collection: string) =>
  `${connectionId}/${database}/${collection}`;

// A shell is a tab of its database; collection names can't contain "\0", so its key is its own.
export const SHELL_TYPE = "Shell";
export const shellKey = (connectionId: string, database: string) => `${connectionId}/${database}/\0shell`;

// Tools that are used for a while, alongside the documents, open in a tab like a collection.
export const TOOL_TYPE = "Tool";
export type Tool =
  | "performance"
  | "operations"
  | "profiler"
  | "relations"
  | "stats"
  | "users"
  | "files"
  | "backups"
  | "compare";
export const TOOL_NAMES: Record<Tool, string> = {
  performance: "Performance",
  operations: "Operations",
  profiler: "Slow queries",
  relations: "Relations",
  stats: "Statistics",
  users: "Users and roles",
  files: "Files",
  backups: "Backups",
  compare: "Compare schemas",
};
// These are about the whole server: their tabs have no database.
export const CONNECTION_TOOLS: ReadonlySet<Tool> = new Set(["performance", "operations"]);
export const isTool = (value: unknown): value is Tool => typeof value === "string" && value in TOOL_NAMES;
export const toolKey = (connectionId: string, database: string, tool: Tool) =>
  `${connectionId}/${CONNECTION_TOOLS.has(tool) ? "" : database}/\0${tool}`;

function withoutTabs(state: TabState, shouldClose: (tab: CollectionTab) => boolean): TabState {
  const tabs = state.tabs.filter((tab) => !shouldClose(tab));

  if (tabs.some((tab) => tab.id === state.activeId)) {
    return { tabs, activeId: state.activeId };
  }

  // The active tab was closed: fall back to the tab that takes its position.
  const closedIndex = Math.max(state.tabs.findIndex((tab) => tab.id === state.activeId), 0);
  const fallback = tabs.length > 0 ? tabs[Math.min(closedIndex, tabs.length - 1)] : null;

  return { tabs, activeId: fallback ? fallback.id : null };
}

function withoutKeys<T>(record: Record<string, T>, shouldDrop: (key: string) => boolean): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !shouldDrop(key)));
}

export function useExplorer() {
  const [connections, setConnections] = useState<ConnectionSummary[]>([]);
  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;
  const [connectionNodes, setConnectionNodes] = useState<Record<string, ConnectionNode>>({});
  const [databaseNodes, setDatabaseNodes] = useState<Record<string, DatabaseNode>>({});
  const [tabState, setTabState] = useState<TabState>({ tabs: [], activeId: null });
  const [listError, setListError] = useState<string | null>(null);

  // Async actions read the latest nodes through refs to avoid acting on stale closures.
  const connectionNodesRef = useRef(connectionNodes);
  connectionNodesRef.current = connectionNodes;
  const databaseNodesRef = useRef(databaseNodes);
  databaseNodesRef.current = databaseNodes;

  const patchConnection = useCallback((id: string, patch: Partial<ConnectionNode>) => {
    setConnectionNodes((nodes) => ({ ...nodes, [id]: { ...(nodes[id] ?? EMPTY_CONNECTION), ...patch } }));
  }, []);

  const patchDatabase = useCallback((key: string, patch: Partial<DatabaseNode>) => {
    setDatabaseNodes((nodes) => ({ ...nodes, [key]: { ...(nodes[key] ?? EMPTY_DATABASE), ...patch } }));
  }, []);

  const dropConnectionState = useCallback((ids: Set<string>) => {
    setConnectionNodes((nodes) => withoutKeys(nodes, (key) => ids.has(key)));
    setDatabaseNodes((nodes) => withoutKeys(nodes, (key) => ids.has(key.split("/")[0])));
    setTabState((state) => withoutTabs(state, (tab) => ids.has(tab.connectionId)));
  }, []);

  const refreshConnections = useCallback(async () => {
    try {
      const next = await mongoApiService.listConnections();
      const nextIds = new Set(next.map((connection) => connection.id));
      const removed = Object.keys(connectionNodesRef.current).filter((id) => !nextIds.has(id));

      // A connection whose environment was edited is locked again by the backend.
      for (const connection of next) {
        const before = connectionsRef.current.find((other) => other.id === connection.id);
        if (before && before.environment !== connection.environment) {
          patchConnection(connection.id, { writesUnlocked: false });
        }
      }

      setConnections(next);
      setListError(null);

      if (removed.length > 0) {
        dropConnectionState(new Set(removed));
      }
    } catch (error) {
      setListError(errorMessage(error, "Failed to load connections"));
    }
  }, [dropConnectionState]);

  useEffect(() => {
    void refreshConnections();
  }, [refreshConnections]);

  // Resolves to whether the connection was established.
  const connect = useCallback(
    async (id: string): Promise<boolean> => {
      patchConnection(id, { status: "connecting", error: undefined });

      try {
        await mongoApiService.connect(id);
        const databases = await mongoApiService.getDatabases(id);
        patchConnection(id, { status: "connected", expanded: true, databases, writesUnlocked: false });
        return true;
      } catch (error) {
        patchConnection(id, {
          status: "error",
          expanded: false,
          databases: [],
          error: errorMessage(error, "Failed to connect"),
        });
        return false;
      }
    },
    [patchConnection],
  );

  const disconnect = useCallback(
    async (id: string) => {
      try {
        await mongoApiService.disconnect(id);
        dropConnectionState(new Set([id]));
      } catch (error) {
        patchConnection(id, { error: errorMessage(error, "Failed to disconnect") });
      }
    },
    [dropConnectionState, patchConnection],
  );

  const setWritesUnlocked = useCallback(
    async (id: string, unlocked: boolean) => {
      await mongoApiService.setWritesUnlocked(id, unlocked);
      patchConnection(id, { writesUnlocked: unlocked });
    },
    [patchConnection],
  );

  const refreshDatabases = useCallback(
    async (id: string) => {
      try {
        const databases = await mongoApiService.getDatabases(id);
        patchConnection(id, { databases, error: undefined });
      } catch (error) {
        patchConnection(id, { error: errorMessage(error, "Failed to load databases") });
      }
    },
    [patchConnection],
  );

  const toggleConnection = useCallback(
    (id: string) => {
      const node = connectionNodesRef.current[id] ?? EMPTY_CONNECTION;

      if (node.status === "connected") {
        patchConnection(id, { expanded: !node.expanded });
      } else if (node.status !== "connecting") {
        void connect(id);
      }
    },
    [connect, patchConnection],
  );

  // Resolves to the collections, or null when they could not be loaded. The database is shown open,
  // unless `expand` is false: the sidebar's filter reads every database without opening them.
  const loadCollections = useCallback(
    async (connectionId: string, database: string, expand = true): Promise<CollectionInfo[] | null> => {
      const key = databaseKey(connectionId, database);
      patchDatabase(key, { status: "loading", error: undefined });

      try {
        const collections = await mongoApiService.getCollections(connectionId, database);
        collections.sort((a, b) => a.name.localeCompare(b.name));
        patchDatabase(key, { status: "loaded", collections, ...(expand ? { expanded: true } : {}) });
        return collections;
      } catch (error) {
        patchDatabase(key, {
          status: "error",
          expanded: true,
          collections: [],
          error: errorMessage(error, "Failed to load collections"),
        });
        return null;
      }
    },
    [patchDatabase],
  );

  const toggleDatabase = useCallback(
    (connectionId: string, database: string) => {
      const key = databaseKey(connectionId, database);
      const node = databaseNodesRef.current[key] ?? EMPTY_DATABASE;

      if (node.status === "loaded") {
        patchDatabase(key, { expanded: !node.expanded });
      } else if (node.status !== "loading") {
        void loadCollections(connectionId, database);
      }
    },
    [loadCollections, patchDatabase],
  );

  const filterNonce = useRef(0);

  // Opens the collection's tab, or switches to it. A `filter` replaces whatever the tab is showing.
  const openCollection = useCallback(
    (connectionId: string, database: string, collection: CollectionInfo, filter?: FilterState) => {
      const id = tabKey(connectionId, database, collection.name);
      const filterRequest = filter && { state: filter, nonce: ++filterNonce.current };
      rememberCollection(connectionId, database, collection.name);

      setTabState((state) => ({
        tabs: state.tabs.some((tab) => tab.id === id)
          ? state.tabs.map((tab) => (tab.id === id && filterRequest ? { ...tab, filterRequest } : tab))
          : [...state.tabs, { id, connectionId, database, collection, filterRequest }],
        activeId: id,
      }));
    },
    [],
  );

  // Opens the shell of a database, or switches to it.
  const openShell = useCallback((connectionId: string, database: string) => {
    const id = shellKey(connectionId, database);
    const collection: CollectionInfo = { name: "Shell", type: SHELL_TYPE, options: null };

    setTabState((state) => ({
      tabs: state.tabs.some((tab) => tab.id === id) ? state.tabs : [...state.tabs, { id, connectionId, database, collection }],
      activeId: id,
    }));
  }, []);

  // Opens a tool in a tab of its own, or switches to it.
  const openTool = useCallback((connectionId: string, database: string, tool: Tool) => {
    const id = toolKey(connectionId, database, tool);
    const where = CONNECTION_TOOLS.has(tool) ? "" : database;
    // The tab shows its database beside its name; a tool of the whole server names its server instead.
    const server = connectionsRef.current.find((connection) => connection.id === connectionId)?.name;
    const name = where || !server ? TOOL_NAMES[tool] : `${TOOL_NAMES[tool]} · ${server}`;
    const collection: CollectionInfo = { name, type: TOOL_TYPE, options: null };

    setTabState((state) => ({
      tabs: state.tabs.some((tab) => tab.id === id)
        ? state.tabs
        : [...state.tabs, { id, connectionId, database: where, collection, tool }],
      activeId: id,
    }));
  }, []);

  // Connections being established by ensureConnected, which callers asking at the same time wait for.
  const pendingConnects = useRef(new Map<string, Promise<boolean>>());

  // Resolves to whether the connection is up, connecting first when it isn't.
  const ensureConnected = useCallback(
    async (connectionId: string): Promise<boolean> => {
      if (connectionNodesRef.current[connectionId]?.status === "connected") return true;

      let pending = pendingConnects.current.get(connectionId);
      if (!pending) {
        pending = connect(connectionId).finally(() => pendingConnects.current.delete(connectionId));
        pendingConnects.current.set(connectionId, pending);
      }
      return pending;
    },
    [connect],
  );

  // Opens a collection by name, with a saved filter applied when given, connecting and loading what is
  // needed first.
  const openSavedFilter = useCallback(
    async (connectionId: string, database: string, collectionName: string, filter?: FilterState) => {
      const connected = await ensureConnected(connectionId);

      // A failed connection already shows its error on the connection itself.
      if (!connected) return;

      const databaseNode = databaseNodesRef.current[databaseKey(connectionId, database)];
      const collections =
        databaseNode?.status === "loaded" ? databaseNode.collections : await loadCollections(connectionId, database);
      const collection = collections?.find((candidate) => candidate.name === collectionName);

      if (collection) {
        openCollection(connectionId, database, collection, filter);
      } else if (collections) {
        setListError(`${database}.${collectionName} was not opened: it was not found.`);
      }
    },
    [ensureConnected, loadCollections, openCollection],
  );

  // Opens the tab a query from the history ran in, and puts the query back there.
  const openQuery = useCallback(
    async (connectionId: string, database: string, collectionName: string | null, what: ReopenWhat) => {
      if (!(await ensureConnected(connectionId))) return;

      const reopen = { ...what, nonce: ++filterNonce.current } as ReopenRequest;
      let id: string;
      let collection: CollectionInfo;

      if (what.kind === "shell") {
        id = shellKey(connectionId, database);
        collection = { name: "Shell", type: SHELL_TYPE, options: null };
      } else {
        const databaseNode = databaseNodesRef.current[databaseKey(connectionId, database)];
        const collections =
          databaseNode?.status === "loaded" ? databaseNode.collections : await loadCollections(connectionId, database);
        const found = collections?.find((candidate) => candidate.name === collectionName);
        if (!found) {
          if (collections) setListError(`The query was not opened: ${database}.${collectionName} was not found.`);
          return;
        }
        id = tabKey(connectionId, database, found.name);
        collection = found;
      }

      setTabState((state) => ({
        tabs: state.tabs.some((tab) => tab.id === id)
          ? state.tabs.map((tab) => (tab.id === id ? { ...tab, reopen } : tab))
          : [...state.tabs, { id, connectionId, database, collection, reopen }],
        activeId: id,
      }));
    },
    [ensureConnected, loadCollections],
  );

  const activateTab = useCallback((id: string) => {
    setTabState((state) => ({ ...state, activeId: id }));
  }, []);

  const closeTab = useCallback((id: string) => {
    setTabState((state) => withoutTabs(state, (tab) => tab.id === id));
  }, []);

  const copies = useRef(0);
  const duplicateTab = useCallback((id: string) => {
    setTabState((state) => duplicate(state, id, ++copies.current));
  }, []);
  const renameTab = useCallback((id: string, title: string) => setTabState((state) => rename(state, id, title)), []);
  const closeOtherTabs = useCallback((id: string) => setTabState((state) => closeOthers(state, id)), []);
  const closeTabsToTheRight = useCallback((id: string) => setTabState((state) => closeToTheRight(state, id)), []);

  // Called after a collection is deleted: close its tabs and list what is left. The database is
  // listed again too, because one that loses its last collection ceases to exist.
  const forgetCollection = useCallback(
    async (connectionId: string, database: string, collection: string) => {
      setTabState((state) => withoutTabs(state, (tab) => isTabOf(tab, connectionId, database, collection)));

      await loadCollections(connectionId, database);
      await refreshDatabases(connectionId);
    },
    [loadCollections, refreshDatabases],
  );

  // Called after a collection is renamed: its tabs follow it, and the database is listed again.
  const collectionRenamed = useCallback(
    async (connectionId: string, database: string, collection: string, newName: string) => {
      setTabState((state) =>
        retargetTabs(state, connectionId, database, collection, newName, {
          from: tabKey(connectionId, database, collection),
          to: tabKey(connectionId, database, newName),
        }),
      );

      await loadCollections(connectionId, database);
    },
    [loadCollections],
  );

  // Called after a database is deleted or renamed: close its tabs and forget what was loaded for it.
  const forgetDatabase = useCallback(
    async (connectionId: string, database: string) => {
      setDatabaseNodes((nodes) => withoutKeys(nodes, (key) => key === databaseKey(connectionId, database)));
      setTabState((state) =>
        withoutTabs(state, (tab) => tab.connectionId === connectionId && tab.database === database),
      );

      await refreshDatabases(connectionId);
    },
    [refreshDatabases],
  );

  // Called after a saved connection is deleted: drop its live client too.
  const forgetConnection = useCallback(
    async (id: string) => {
      try {
        await mongoApiService.disconnect(id);
      } catch {
        // The saved connection is already gone; a failed disconnect leaves nothing to show.
      }

      await refreshConnections();
    },
    [refreshConnections],
  );

  return {
    connections,
    connectionNodes,
    databaseNodes,
    tabs: tabState.tabs,
    activeTabId: tabState.activeId,
    listError,
    refreshConnections,
    connect,
    ensureConnected,
    disconnect,
    setWritesUnlocked,
    refreshDatabases,
    toggleConnection,
    loadCollections,
    toggleDatabase,
    openCollection,
    openShell,
    openTool,
    openSavedFilter,
    openQuery,
    forgetDatabase,
    forgetCollection,
    collectionRenamed,
    activateTab,
    closeTab,
    duplicateTab,
    renameTab,
    closeOtherTabs,
    closeTabsToTheRight,
    forgetConnection,
  };
}

export type Explorer = ReturnType<typeof useExplorer>;
