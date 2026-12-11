import {
  Activity,
  ArrowUpCircle,
  ChartLine,
  DatabaseZap,
  Filter,
  History,
  Moon,
  Pencil,
  Plus,
  Search,
  Settings,
  Sun,
  Upload,
  X,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import { HomeScreen } from "./HomeScreen";
import { StatusOfTab } from "./StatusOfTab";
import { SettingsDialog } from "./SettingsDialog";
import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { Button, IconButton } from "../components/ui/button";
import { CloneDatabaseDialog } from "../features/clone/CloneDatabaseDialog";
import { CompareContext, type Compare, type CompareSide } from "../features/compare/compareContext";
import { CopyDocumentsDialog } from "../features/copy/CopyDocumentsDialog";
import { CreateCollectionDialog } from "../features/databases/CreateCollectionDialog";
import { CreateDatabaseDialog } from "../features/databases/CreateDatabaseDialog";
import { DeleteCollectionDialog } from "../features/databases/DeleteCollectionDialog";
import { DeleteDatabaseDialog } from "../features/databases/DeleteDatabaseDialog";
import { ConnectionDialog } from "../features/connections/ConnectionDialog";
import { CollectionView } from "../features/explorer/CollectionView";
import { ExportDatabaseDialog } from "../features/export/ExportDatabaseDialog";
import { ImportDatabaseDialog } from "../features/import/ImportDatabaseDialog";
import { BackupFailures } from "../features/backups/BackupFailures";
import { QueryHistoryDialog } from "../features/queryHistory/QueryHistoryDialog";
import type { QueryEntry } from "../features/queryHistory/queryHistory";
import {
  databaseMenu,
  ExplorerTree,
  type CollectionAction,
  type DatabaseAction,
} from "../features/explorer/ExplorerTree";
import { runShortcut, tabCommands } from "./commands";
import { describeWork, unsavedWork } from "./unsaved";
import { zoom } from "../lib/zoom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useConfirm } from "../components/ui/confirm";
import { tabTitle } from "../features/explorer/tabActions";
import { useReopenTabs } from "../features/explorer/reopenTabs";
import { RenameCollectionDialog } from "../features/databases/RenameCollectionDialog";
import { ExportDocumentsDialog } from "../features/export/ExportDocumentsDialog";
import { ImportDocumentsDialog } from "../features/import/ImportDocumentsDialog";
import { databaseKey, isTool, useExplorer, type Explorer } from "../features/explorer/useExplorer";
import { readStored, writeStored } from "../lib/storage";
import { useTheme } from "../lib/theme";
import { mongoApiService, type CollectionInfo } from "../services/mongoApiService";
import { errorMessage } from "../lib/format";
import { useAnyCollectionChanges } from "../lib/collectionEvents";
import { CommandPalette, type PaletteGroup } from "./CommandPalette";
import { UpdateDialog, useAppVersion } from "../features/updates/UpdateDialog";
import { checkForUpdates, checkSoonAfterStartup, installUpdate, useUpdateState } from "../features/updates/updates";
import { WorkspaceContext, type Workspace } from "./workspace";
import { TabBar } from "./TabBar";
import { ToolView } from "./ToolView";
import { JobsButton } from "./JobsButton";
import { DialogHost, openDialog } from "../features/activity/jobs";

const SIDEBAR_KEY = "sidebarWidth";
const SIDEBAR_HIDDEN_KEY = "sidebarHidden";
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 520;
const SIDEBAR_DEFAULT = 280;

const clampWidth = (width: number) => Math.min(Math.max(width, SIDEBAR_MIN), SIDEBAR_MAX);

// null means closed; connectionId null creates a connection, an id edits the saved one.
type DialogTarget = { connectionId: string | null } | null;

function Kbd({ children }: { children: string }) {
  return <kbd className="rounded border bg-app px-1 font-sans text-xs text-subtle">{children}</kbd>;
}

export default function App() {
  const explorer = useExplorer();
  const [theme, toggleTheme] = useTheme();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // The document marked to be compared with another, from any tab.
  const [marked, setMarked] = useState<CompareSide | null>(null);
  const compare = useMemo<Compare>(() => ({ marked, mark: setMarked }), [marked]);
  const { connections, ensureConnected, refreshDatabases, loadCollections, openSavedFilter } = explorer;
  const workspace = useMemo<Workspace>(
    () => ({
      connections,
      ensureConnected,
      refreshTree: async (connectionId, database) => {
        await refreshDatabases(connectionId);
        await loadCollections(connectionId, database);
      },
      openCollection: (connectionId, database, collection) =>
        void openSavedFilter(connectionId, database, collection, { conditions: [], match: "all", sort: null }),
    }),
    [connections, ensureConnected, refreshDatabases, loadCollections, openSavedFilter],
  );
  const [dialog, setDialog] = useState<DialogTarget>(null);

  // Puts a query from the history back in the tab it ran in.
  const openHistoryEntry = (entry: QueryEntry) => {
    const { connectionId, database, collection } = entry;
    if (entry.kind === "filter" && entry.state && collection) {
      void explorer.openSavedFilter(connectionId, database, collection, entry.state);
    } else if (entry.kind === "filter" || entry.kind === "json") {
      void explorer.openQuery(connectionId, database, collection, {
        kind: "json",
        filter: entry.filter ?? "",
        sort: entry.sort ?? "",
      });
    } else if (entry.kind === "pipeline") {
      void explorer.openQuery(connectionId, database, collection, { kind: "pipeline", text: entry.text });
    } else {
      void explorer.openQuery(connectionId, database, null, { kind: "shell", language: entry.kind, text: entry.text });
    }
  };
  // Windows of jobs, which go on when closed: they are opened in the dialog host, apart from what opened them.
  const databasesOf = (connectionId: string) =>
    (explorer.connectionNodes[connectionId]?.databases ?? []).map((database) => database.name);
  const importDatabase = (connectionId: string, from: { database?: string; path?: string } = {}) =>
    openDialog((close) => (
      <ImportDatabaseDialog
        connectionId={connectionId}
        existing={databasesOf(connectionId)}
        initialTarget={from.database}
        initialPath={from.path}
        onClose={close}
        onImported={() => void explorer.refreshDatabases(connectionId)}
      />
    ));
  const exportDatabase = (connectionId: string, database: string) =>
    openDialog((close) => <ExportDatabaseDialog connectionId={connectionId} database={database} onClose={close} />);
  const cloneDatabase = (mode: "clone" | "rename", connectionId: string, database: string) =>
    openDialog((close) => (
      <CloneDatabaseDialog
        mode={mode}
        connectionId={connectionId}
        database={database}
        existing={databasesOf(connectionId)}
        onClose={close}
        onCloned={() =>
          // After a rename the old name is gone: its tabs and loaded collections go with it.
          void (mode === "rename"
            ? explorer.forgetDatabase(connectionId, database)
            : explorer.refreshDatabases(connectionId))
        }
      />
    ));
  const collectionJob = (action: "copy" | "export" | "import", connectionId: string, database: string, collection: string) =>
    openDialog((close) =>
      action === "copy" ? (
        <CopyDocumentsDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          scope={{ kind: "collection" }}
          onClose={close}
        />
      ) : action === "export" ? (
        <ExportDocumentsDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          filter=""
          sort=""
          description={null}
          total={null}
          onClose={close}
        />
      ) : (
        <ImportDocumentsDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          confirmWrites={environmentOf(connectionId) === "production"}
          onClose={close}
        />
      ),
    );
  // The sizes in the sidebar follow the documents: imports, copies, syncs and edits change them. The server
  // writes a new size on disk only at its next checkpoint, every 60 seconds, so they are read again a second
  // after the latest change of a connection and once more past that checkpoint.
  const explorerRef = useRef(explorer);
  explorerRef.current = explorer;
  const sizeRefreshes = useRef(new Map<string, ReturnType<typeof setTimeout>[]>());
  useAnyCollectionChanges(({ connectionId }) => {
    sizeRefreshes.current.get(connectionId)?.forEach(clearTimeout);
    const refresh = () => {
      if (explorerRef.current.connectionNodes[connectionId]?.status === "connected") {
        void explorerRef.current.refreshDatabases(connectionId);
      }
    };
    sizeRefreshes.current.set(connectionId, [setTimeout(refresh, 1_000), setTimeout(refresh, 65_000)]);
  });
  // Id of the connection a new database is being created on.
  const [creatingOn, setCreatingOn] = useState<string | null>(null);
  // Why deleting a connection from its menu failed, shown in the sidebar where it was asked.
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // The collection a dialog is open for from the sidebar, and which one.
  const [collectionDialog, setCollectionDialog] = useState<{
    action: Exclude<CollectionAction, "delete">;
    connectionId: string;
    database: string;
    collection: string;
  } | null>(null);
  // The collection whose deletion is waiting for confirmation.
  const [deletingCollection, setDeletingCollection] = useState<{
    connectionId: string;
    database: string;
    collection: CollectionInfo;
  } | null>(null);
  // The database a dialog is open for, and which one: users, clone or export.
  const [databaseDialog, setDatabaseDialog] = useState<{
    action: DatabaseAction;
    connectionId: string;
    database: string;
  } | null>(null);
  const [treeFilter, setTreeFilter] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const update = useUpdateState();
  const version = useAppVersion();
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    clampWidth(Number(readStored(SIDEBAR_KEY)) || SIDEBAR_DEFAULT),
  );
  const dragging = useRef(false);
  // Hidden with Ctrl+B or from the status bar, to give a narrow window's room to the open tab; remembered.
  const [sidebarHidden, setSidebarHidden] = useState(() => readStored(SIDEBAR_HIDDEN_KEY) === "true");
  const toggleSidebar = () =>
    setSidebarHidden((hidden) => {
      writeStored(SIDEBAR_HIDDEN_KEY, String(!hidden));
      return !hidden;
    });

  const { activeTabId } = explorer;
  useReopenTabs(explorer);
  useEffect(() => checkSoonAfterStartup(), []);
  const [confirm, confirmDialog] = useConfirm();
  // Read by the window's close handler, registered once.
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;

  // Resolves to whether tabs may close: at once, unless closing would lose work, which asks first.
  // `verb` names what closes them, as the question and its button say it.
  const allowClosing = (tabIds: string[], title: string, verb: "Close" | "Disconnect" = "Close") => {
    const lost = unsavedWork(tabIds);
    if (lost.length === 0) return Promise.resolve(true);
    return confirm({
      title,
      description: `${verb === "Close" ? "Closing" : "Disconnecting"} would lose ${describeWork(lost)}.`,
      confirmLabel: `${verb} anyway`,
    });
  };
  // Installing closes the application, so it asks first like closing the window does.
  const install = async () => {
    const lost = unsavedWork();
    if (
      lost.length > 0 &&
      !(await confirm({
        title: "Install the update?",
        description: `Installing restarts Taliaturi, which would lose ${describeWork(lost)}.`,
        confirmLabel: "Install anyway",
      }))
    )
      return;
    void installUpdate();
  };
  const checkNow = () => {
    setUpdateOpen(true);
    void checkForUpdates();
  };
  const tabName = (id: string) => {
    const tab = explorer.tabs.find((other) => other.id === id);
    return tab ? tabTitle(tab) : "this tab";
  };
  const closeTab = async (id: string) => {
    if (await allowClosing([id], `Close ${tabName(id)}?`)) explorer.closeTab(id);
  };
  const closeOtherTabs = async (id: string) => {
    const others = explorer.tabs.filter((tab) => tab.id !== id).map((tab) => tab.id);
    if (await allowClosing(others, "Close the other tabs?")) explorer.closeOtherTabs(id);
  };
  const closeTabsToTheRight = async (id: string) => {
    const index = explorer.tabs.findIndex((tab) => tab.id === id);
    const right = explorer.tabs.slice(index + 1).map((tab) => tab.id);
    if (await allowClosing(right, "Close the tabs to the right?")) explorer.closeTabsToTheRight(id);
  };
  // Disconnecting closes the connection's tabs.
  const guardedExplorer: Explorer = {
    ...explorer,
    disconnect: async (id: string) => {
      const tabs = explorer.tabs.filter((tab) => tab.connectionId === id).map((tab) => tab.id);
      const name = explorer.connections.find((connection) => connection.id === id)?.name ?? "the connection";
      if (await allowClosing(tabs, `Disconnect from ${name}?`, "Disconnect")) await explorer.disconnect(id);
    },
  };
  // Asked like Delete in the connection's dialog; its open tabs close with it, which asks first when work would be lost.
  const deleteConnection = async (id: string) => {
    const name = explorer.connections.find((connection) => connection.id === id)?.name ?? "without a name";
    const deleted = await confirm({
      title: `Delete the connection ${name}?`,
      description:
        "Its address, password and saved filters are removed from this computer. The databases on the server are not touched.",
      confirmLabel: "Delete connection",
    });
    if (!deleted) return;
    const tabs = explorer.tabs.filter((tab) => tab.connectionId === id).map((tab) => tab.id);
    if (!(await allowClosing(tabs, `Close the tabs of ${name}?`))) return;

    try {
      await mongoApiService.deleteConnection(id);
      await explorer.forgetConnection(id);
      setDeleteError(null);
    } catch (cause) {
      setDeleteError(errorMessage(cause, "Failed to delete the connection"));
    }
  };
  const closeTabRef = useRef(closeTab);
  closeTabRef.current = closeTab;

  // Closing the window asks first when something would be lost: work not saved, or operations running.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;

    try {
      const appWindow = getCurrentWindow();
      appWindow
        .onCloseRequested(async (event) => {
          const lost = unsavedWork();
          if (lost.length === 0) return;
          event.preventDefault();
          const close = await confirmRef.current({
            title: "Close Taliaturi?",
            description: `Closing would lose ${describeWork(lost)}.`,
            confirmLabel: "Close anyway",
          });
          if (close) await appWindow.destroy();
        })
        .then((stop) => (disposed ? stop() : (unlisten = stop)))
        .catch(() => {
          // Outside the desktop application there is no window to watch.
        });
    } catch {
      // Same: no Tauri window.
    }

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const modified = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
      // F5 never reloads the window, which would close every tab: it refreshes the open one.
      if (event.key === "F5" && !modified) {
        event.preventDefault();
        if (!document.querySelector("[role=dialog]")) runShortcut(activeTabId, "F5");
        return;
      }

      // Ctrl + and Ctrl − change the size of everything, Ctrl 0 brings it back, as in a browser; + may
      // need Shift on some keyboards.
      if ((event.ctrlKey || event.metaKey) && !event.altKey && ["=", "+", "-", "0"].includes(event.key)) {
        event.preventDefault();
        zoom(event.key === "0" ? 0 : event.key === "-" ? -1 : 1);
        return;
      }

      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;

      const key = event.key.toLowerCase();

      if (key === "f" && !document.querySelector("[role=dialog]") && runShortcut(activeTabId, "Ctrl+F")) {
        event.preventDefault();
        return;
      }

      if (key === ",") {
        event.preventDefault();
        setSettingsOpen(true);
      } else if (key === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      } else if (key === "b") {
        event.preventDefault();
        toggleSidebar();
      } else if (key === "w" && activeTabId) {
        event.preventDefault();
        void closeTabRef.current(activeTabId);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeTabId]);

  const handleResizeStart = (event: PointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleResizeMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragging.current) {
      setSidebarWidth(clampWidth(event.clientX));
    }
  };

  const handleResizeEnd = () => {
    if (dragging.current) {
      dragging.current = false;
      writeStored(SIDEBAR_KEY, String(sidebarWidth));
    }
  };

  const openNewConnection = () => setDialog({ connectionId: null });
  const runDatabaseAction = (action: DatabaseAction, connectionId: string, database: string) => {
    if (action === "shell") explorer.openShell(connectionId, database);
    else if (action === "import") importDatabase(connectionId, { database });
    else if (action === "export") exportDatabase(connectionId, database);
    else if (action === "clone" || action === "rename") cloneDatabase(action, connectionId, database);
    else if (isTool(action)) explorer.openTool(connectionId, database, action);
    else setDatabaseDialog({ action, connectionId, database });
  };
  const activeTab = explorer.tabs.find((tab) => tab.id === activeTabId);
  const connectionName = (id: string) =>
    explorer.connections.find((connection) => connection.id === id)?.name ?? "Unknown connection";
  const environmentOf = (id: string) =>
    explorer.connections.find((connection) => connection.id === id)?.environment ?? "none";
  const connectedCount = Object.values(explorer.connectionNodes).filter(
    (node) => node.status === "connected",
  ).length;

  // What the palette offers on the open tab: its collection's commands, then its database's and its connection's.
  const paletteGroups = (): PaletteGroup[] => {
    if (!activeTab) return [];
    const { connectionId, database } = activeTab;
    const connected = explorer.connectionNodes[connectionId]?.status === "connected";

    return [
      { heading: activeTab.collection.name, commands: tabCommands(activeTab.id) },
      {
        heading: `Database ${database}`,
        commands: databaseMenu(database).flatMap(({ items }) =>
          items.map(({ action, label, icon }) => ({
            id: `database:${action}`,
            label,
            keywords: `database ${database}`,
            icon,
            run: () => runDatabaseAction(action, connectionId, database),
          })),
        ),
      },
      {
        heading: `Connection ${connectionName(connectionId)}`,
        commands: [
          ...(connected
            ? [
                { id: "connection:create", label: "Create database…", icon: <DatabaseZap />, run: () => setCreatingOn(connectionId) },
                {
                  id: "connection:import",
                  label: "Import database…",
                  icon: <Upload />,
                  run: () => importDatabase(connectionId),
                },
                {
                  id: "connection:operations",
                  label: "Operations in progress",
                  keywords: "running kill",
                  icon: <Activity />,
                  run: () => explorer.openTool(connectionId, "", "operations"),
                },
                {
                  id: "connection:performance",
                  label: "Performance",
                  keywords: "charts server load",
                  icon: <ChartLine />,
                  run: () => explorer.openTool(connectionId, "", "performance"),
                },
              ]
            : []),
          { id: "connection:edit", label: "Edit connection…", icon: <Pencil />, run: () => setDialog({ connectionId }) },
        ],
      },
    ].filter((group) => group.commands.length > 0);
  };

  return (
    <WorkspaceContext.Provider value={workspace}>
    <CompareContext.Provider value={compare}>
      <div className="flex h-full flex-col">
        <div className="flex min-h-0 flex-1">
          <aside style={{ width: sidebarWidth }} hidden={sidebarHidden} className="flex shrink-0 flex-col bg-panel">
            <div className="flex gap-1.5 p-2">
              {/* Filters the tree by name; the palette, which searches everything, is a button away. */}
              <div className="relative min-w-0 flex-1">
                <Filter className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle" />
                <input
                  value={treeFilter}
                  onChange={(event) => setTreeFilter(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setTreeFilter("");
                    // Down goes on to the first row shown.
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      document.querySelector<HTMLElement>("[role=tree] [role=treeitem]")?.focus();
                    }
                  }}
                  aria-label="Filter databases and collections by name"
                  placeholder="Filter by name"
                  spellCheck={false}
                  className="h-8 w-full rounded-md border bg-app pr-7 pl-8 text-fg placeholder:text-subtle focus-visible:border-accent focus-visible:outline-none"
                />
                {treeFilter && (
                  <button
                    type="button"
                    title="Clear the filter"
                    aria-label="Clear the filter"
                    onClick={() => setTreeFilter("")}
                    className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded text-subtle hover:text-fg [&_svg]:size-3.5"
                  >
                    <X />
                  </button>
                )}
              </div>
              <button
                type="button"
                title="Commands, collections and saved filters (Ctrl K)"
                onClick={() => setPaletteOpen(true)}
                className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border bg-app px-2 text-subtle transition-colors hover:text-fg"
              >
                <Search className="size-3.5" />
                <Kbd>Ctrl K</Kbd>
              </button>
            </div>

            <div className="flex h-7 items-center justify-between pr-1.5 pl-3 select-none">
              <span className="text-xs font-semibold tracking-wide text-subtle uppercase">Connections</span>
              <IconButton label="New connection" onClick={openNewConnection}>
                <Plus />
              </IconButton>
            </div>

            {explorer.listError && (
              <p className="px-3 py-1 text-xs break-words text-danger">{explorer.listError}</p>
            )}
            {deleteError && <p className="px-3 py-1 text-xs break-words text-danger">{deleteError}</p>}

            {explorer.connections.length === 0 && !explorer.listError ? (
              <div className="px-3 py-2 text-muted">
                <p>No saved connections.</p>
                <Button className="mt-3 w-full" onClick={openNewConnection}>
                  <Plus className="size-3.5" />
                  New connection
                </Button>
              </div>
            ) : (
              <ExplorerTree
                explorer={guardedExplorer}
                filter={treeFilter}
                onEditConnection={(connectionId) => setDialog({ connectionId })}
                onDeleteConnection={(connectionId) => void deleteConnection(connectionId)}
                onImportDatabase={(connectionId) => importDatabase(connectionId)}
                onCreateDatabase={setCreatingOn}
                onOperations={(connectionId) => explorer.openTool(connectionId, "", "operations")}
                onPerformance={(connectionId) => explorer.openTool(connectionId, "", "performance")}
                onCollectionAction={(action, connectionId, database, collection) => {
                  if (action === "delete") setDeletingCollection({ connectionId, database, collection });
                  else if (action === "copy" || action === "export" || action === "import")
                    collectionJob(action, connectionId, database, collection.name);
                  else setCollectionDialog({ action, connectionId, database, collection: collection.name });
                }}
                onDatabaseAction={runDatabaseAction}
              />
            )}
          </aside>

          <div
            role="separator"
            aria-orientation="vertical"
            hidden={sidebarHidden}
            onPointerDown={handleResizeStart}
            onPointerMove={handleResizeMove}
            onPointerUp={handleResizeEnd}
            onPointerCancel={handleResizeEnd}
            className="w-px shrink-0 cursor-col-resize bg-line transition-colors after:absolute after:inset-y-0 after:-left-1 after:w-2 relative hover:bg-accent active:bg-accent"
          />

          <main className="flex min-w-0 flex-1 flex-col">
            <BackupFailures
              onOpen={(connectionId, database) => explorer.openTool(connectionId, database, "backups")}
            />
            {activeTab ? (
              <>
                <TabBar
                  tabs={explorer.tabs}
                  activeTabId={activeTabId}
                  onActivate={explorer.activateTab}
                  onClose={(id) => void closeTab(id)}
                  onRename={explorer.renameTab}
                  onDuplicate={explorer.duplicateTab}
                  onCloseOthers={(id) => void closeOtherTabs(id)}
                  onCloseToTheRight={(id) => void closeTabsToTheRight(id)}
                  environmentOf={environmentOf}
                />
                {/* Every open tab stays mounted so its query and results survive tab switches. */}
                {explorer.tabs.map((tab) => (
                  <div key={tab.id} hidden={tab.id !== activeTabId} className="flex min-h-0 flex-1 flex-col">
                    {tab.tool ? (
                      <ToolView
                        tab={tab}
                        connectionName={connectionName(tab.connectionId)}
                        production={environmentOf(tab.connectionId) === "production"}
                        locked={
                          environmentOf(tab.connectionId) === "production" &&
                          !explorer.connectionNodes[tab.connectionId]?.writesUnlocked
                        }
                        onOpenCollection={(collection) =>
                          void explorer.openSavedFilter(tab.connectionId, tab.database, collection)
                        }
                        onOpenQuery={(collection, filter, sort) =>
                          void explorer.openQuery(tab.connectionId, tab.database, collection, { kind: "json", filter, sort })
                        }
                        onRestore={(path) =>
                          // The connection must be open to write into it.
                          void ensureConnected(tab.connectionId).then(() => importDatabase(tab.connectionId, { path }))
                        }
                        onSchemaChanged={(target) => void workspace.refreshTree(target.connectionId, target.database)}
                        onClose={() => void closeTab(tab.id)}
                      />
                    ) : (
                    <CollectionView
                      tab={tab}
                      connectionName={connectionName(tab.connectionId)}
                      environment={environmentOf(tab.connectionId)}
                      writesUnlocked={explorer.connectionNodes[tab.connectionId]?.writesUnlocked ?? false}
                      onSetWritesUnlocked={(unlocked) => explorer.setWritesUnlocked(tab.connectionId, unlocked)}
                      onOpenCollection={(name, filter) => void explorer.openSavedFilter(tab.connectionId, tab.database, name, filter)}
                    />
                    )}
                  </div>
                ))}
              </>
            ) : (
              <HomeScreen
                explorer={guardedExplorer}
                onNewConnection={openNewConnection}
                onSettings={() => setSettingsOpen(true)}
              />
            )}
          </main>
        </div>

        <footer className="flex h-6 shrink-0 items-center justify-between border-t bg-panel pr-1 pl-1 text-xs text-muted select-none">
          <IconButton
            label={sidebarHidden ? "Show the sidebar (Ctrl+B)" : "Hide the sidebar (Ctrl+B)"}
            className="mr-1.5 size-5"
            onClick={toggleSidebar}
          >
            {sidebarHidden ? <PanelLeftOpen /> : <PanelLeftClose />}
          </IconButton>
          <span className="flex shrink-0 items-center gap-1.5">
            <span className={connectedCount > 0 ? "size-1.5 rounded-full bg-accent" : "size-1.5 rounded-full bg-subtle"} />
            {connectedCount > 0 ? `${connectedCount} connected` : "Not connected"}
          </span>
          <StatusOfTab tab={activeTab ?? null} connectionName={activeTab ? connectionName(activeTab.connectionId) : ""} />
          <span className="flex-1" />
          <JobsButton />
          {(update.status === "available" || update.status === "downloading" || update.status === "installing") && (
            <button
              type="button"
              onClick={() => setUpdateOpen(true)}
              className="mr-1 flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-accent hover:bg-hover"
            >
              <ArrowUpCircle className="size-3" />
              {update.status === "available"
                ? `Version ${update.version} available`
                : update.status === "installing" || !update.total
                  ? "Installing update…"
                  : `Downloading update ${Math.round((update.received / update.total) * 100)}%`}
            </button>
          )}
          <button
            type="button"
            onClick={() => setHistoryOpen(true)}
            className="mr-1 flex h-5 items-center gap-1 rounded px-1.5 hover:bg-hover hover:text-fg"
          >
            <History className="size-3" />
            Query history
          </button>
          <IconButton
            label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            className="size-5"
            onClick={toggleTheme}
          >
            {theme === "dark" ? <Sun /> : <Moon />}
          </IconButton>
          {version && (
            <button
              type="button"
              title="The version running. Click to look for a newer one."
              onClick={checkNow}
              className="mr-0.5 flex h-5 items-center rounded px-1.5 tabular-nums hover:bg-hover hover:text-fg"
            >
              v{version}
            </button>
          )}
          <IconButton label="Settings (Ctrl ,)" className="size-5" onClick={() => setSettingsOpen(true)}>
            <Settings />
          </IconButton>
        </footer>

        {settingsOpen && (
          <SettingsDialog
            theme={theme}
            onToggleTheme={toggleTheme}
            onShowUpdate={() => {
              setSettingsOpen(false);
              setUpdateOpen(true);
            }}
            onClose={() => setSettingsOpen(false)}
          />
        )}

        {updateOpen && <UpdateDialog onInstall={() => void install()} onClose={() => setUpdateOpen(false)} />}

        {confirmDialog}

        <DialogHost />

        <CommandPalette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          explorer={guardedExplorer}
          theme={theme}
          onToggleTheme={toggleTheme}
          onNewConnection={openNewConnection}
          onQueryHistory={() => setHistoryOpen(true)}
          onSettings={() => setSettingsOpen(true)}
          onCheckUpdates={checkNow}
          groups={paletteOpen ? paletteGroups() : []}
        />

        {historyOpen && (
          <QueryHistoryDialog
            connections={explorer.connections}
            onOpen={(entry) => {
              setHistoryOpen(false);
              openHistoryEntry(entry);
            }}
            onClose={() => setHistoryOpen(false)}
          />
        )}

        {databaseDialog?.action === "createCollection" && (
          <CreateCollectionDialog
            connectionId={databaseDialog.connectionId}
            database={databaseDialog.database}
            onClose={() => setDatabaseDialog(null)}
            onCreated={() => void explorer.loadCollections(databaseDialog.connectionId, databaseDialog.database)}
          />
        )}

        {collectionDialog?.action === "rename" && (
          <RenameCollectionDialog
            connectionId={collectionDialog.connectionId}
            database={collectionDialog.database}
            collection={collectionDialog.collection}
            onClose={() => setCollectionDialog(null)}
            onRenamed={(newName) =>
              void explorer.collectionRenamed(
                collectionDialog.connectionId,
                collectionDialog.database,
                collectionDialog.collection,
                newName,
              )
            }
          />
        )}

        {deletingCollection && (
          <DeleteCollectionDialog
            connectionId={deletingCollection.connectionId}
            database={deletingCollection.database}
            collection={deletingCollection.collection}
            last={
              explorer.databaseNodes[databaseKey(deletingCollection.connectionId, deletingCollection.database)]
                ?.collections.length === 1
            }
            onClose={() => setDeletingCollection(null)}
            onDeleted={() =>
              void explorer.forgetCollection(
                deletingCollection.connectionId,
                deletingCollection.database,
                deletingCollection.collection.name,
              )
            }
          />
        )}

        {databaseDialog?.action === "delete" && (
          <DeleteDatabaseDialog
            connectionId={databaseDialog.connectionId}
            database={databaseDialog.database}
            onClose={() => setDatabaseDialog(null)}
            onDeleted={() => void explorer.forgetDatabase(databaseDialog.connectionId, databaseDialog.database)}
          />
        )}

        {creatingOn && (
          <CreateDatabaseDialog
            connectionId={creatingOn}
            existing={(explorer.connectionNodes[creatingOn]?.databases ?? []).map((database) => database.name)}
            onClose={() => setCreatingOn(null)}
            onCreated={() => void explorer.refreshDatabases(creatingOn)}
          />
        )}

        {dialog && (
          <ConnectionDialog
            connectionId={dialog.connectionId}
            onClose={() => setDialog(null)}
            onSaved={async (id, created) => {
              await explorer.refreshConnections();
              // A connection just added is the one wanted next: it opens at once.
              if (created) void explorer.connect(id);
            }}
            onDeleted={explorer.forgetConnection}
          />
        )}
      </div>
    </CompareContext.Provider>
    </WorkspaceContext.Provider>
  );
}
