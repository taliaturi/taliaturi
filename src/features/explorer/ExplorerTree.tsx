import {
  Activity,
  ChartLine,
  Timer,
  Files,
  Network,
  ChartColumn,
  ChevronRight,
  CopyPlus,
  Database,
  DatabaseZap,
  DatabaseBackup,
  SquareTerminal,
  GitCompareArrows,
  Download,
  Ellipsis,
  Eye,
  ListPlus,
  LoaderCircle,
  Pencil,
  Plug,
  RefreshCw,
  SquareArrowOutUpRight,
  Table2,
  TextCursorInput,
  Trash2,
  Unplug,
  Upload,
  Users,
} from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { IconButton } from "../../components/ui/button";
import { EnvironmentBadge } from "../connections/environment";
import { MenuItem } from "../../components/ui/menu-item";
import { Popover, PopoverAnchor, PopoverContent } from "../../components/ui/popover";
import { cn } from "../../lib/cn";
import { formatBytes } from "../../lib/format";
import type { CollectionInfo } from "../../services/mongoApiService";
import {
  databaseKey,
  EMPTY_CONNECTION,
  EMPTY_DATABASE,
  type ConnectionNode,
  type Explorer,
  type Tool,
} from "./useExplorer";
import { isTabOf } from "./tabActions";

// The same icons as the menu items that open each tool.
const TOOL_ICONS: Record<Tool, typeof Table2> = {
  performance: ChartLine,
  operations: Activity,
  profiler: Timer,
  relations: Network,
  stats: ChartColumn,
  users: Users,
  files: Files,
  backups: DatabaseBackup,
  compare: GitCompareArrows,
};

export function CollectionIcon({ type, tool, className }: { type: string; tool?: Tool; className?: string }) {
  const Icon = tool
    ? TOOL_ICONS[tool]
    : type === "View"
      ? Eye
      : type === "Timeseries"
        ? Activity
        : type === "Shell"
          ? SquareTerminal
          : Table2;
  return <Icon className={cn("size-3.5 shrink-0", className)} />;
}

interface RowProps {
  // Identifies the row for keyboard focus.
  rowKey: string;
  depth: number;
  label: string;
  // The text the sidebar is filtered by, shown in bold within the label.
  match?: string;
  icon: ReactNode;
  expanded?: boolean;
  busy?: boolean;
  selected?: boolean;
  trailing?: ReactNode;
  // Shown right after the label, e.g. a connection's environment.
  badge?: ReactNode;
  actions?: ReactNode;
  // Keeps the actions visible when the pointer is elsewhere, e.g. while a menu of the row is open.
  pinned?: boolean;
  onActivate: () => void;
  // Opens the row's menu where it was right-clicked (or at the row, from the keyboard's menu key).
  onMenu?: (anchor: DOMRect) => void;
}

function Row({
  rowKey,
  depth,
  label,
  match,
  icon,
  expanded,
  busy,
  selected,
  trailing,
  badge,
  actions,
  pinned,
  onActivate,
  onMenu,
}: RowProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      onActivate();
    }
  };

  return (
    <div
      role="treeitem"
      aria-expanded={expanded}
      aria-selected={selected}
      // One row at a time is reached with Tab; the arrows move between rows (see the tree).
      tabIndex={-1}
      data-key={rowKey}
      data-depth={depth}
      onClick={onActivate}
      onKeyDown={handleKeyDown}
      onContextMenu={
        onMenu &&
        ((event) => {
          event.preventDefault();
          // The menu key gives no pointer position: the menu opens under the row instead.
          onMenu(
            event.clientX === 0 && event.clientY === 0
              ? event.currentTarget.getBoundingClientRect()
              : new DOMRect(event.clientX, event.clientY, 0, 0),
          );
        })
      }
      style={{ paddingLeft: 8 + depth * 14 }}
      className={cn(
        "group flex h-7 cursor-pointer items-center gap-1.5 pr-1.5 text-fg hover:bg-hover",
        selected && "bg-selected hover:bg-selected",
      )}
    >
      <span className="flex size-3.5 shrink-0 items-center justify-center text-subtle">
        {busy ? (
          <LoaderCircle className="size-3.5 animate-spin" />
        ) : expanded !== undefined ? (
          <ChevronRight className={cn("size-3.5 transition-transform", expanded && "rotate-90")} />
        ) : null}
      </span>
      {icon}
      <span className="min-w-0 truncate">
        <Highlighted text={label} match={match} />
      </span>
      {badge}
      <span className="flex-1" />
      {trailing && (
        <span className={cn("shrink-0 text-xs text-subtle group-hover:hidden", pinned && "hidden")}>{trailing}</span>
      )}
      {actions && (
        <span
          className={cn(
            "shrink-0 items-center group-focus-within:flex group-hover:flex",
            pinned ? "flex" : "hidden",
          )}
        >
          {actions}
        </span>
      )}
    </div>
  );
}

// The label with the part matching the filter in bold.
function Highlighted({ text, match }: { text: string; match?: string }) {
  const at = match ? text.toLowerCase().indexOf(match) : -1;
  if (!match || at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <strong className="font-semibold text-accent">{text.slice(at, at + match.length)}</strong>
      {text.slice(at + match.length)}
    </>
  );
}

function Note({ depth, tone = "muted", children }: { depth: number; tone?: "muted" | "danger"; children: string }) {
  return (
    <div
      title={children}
      style={{ paddingLeft: 8 + depth * 14 + 20 }}
      className={cn("truncate py-1 pr-2 text-xs", tone === "danger" ? "text-danger" : "text-subtle")}
    >
      {children}
    </div>
  );
}

// The name of a group of menu items, below a line that parts it from the items above.
function Heading({ children }: { children: string }) {
  return <p className="mt-1 border-t px-2 pt-1.5 pb-0.5 text-xs font-medium text-subtle">{children}</p>;
}

function StatusDot({ status }: { status: ConnectionNode["status"] }) {
  return (
    <span
      className={cn(
        "size-2 shrink-0 rounded-full",
        status === "connected" && "bg-accent",
        status === "error" && "bg-danger",
        (status === "disconnected" || status === "connecting") && "border border-subtle",
      )}
    />
  );
}

// Row actions must not also trigger the row's own click.
const isolated = (action: () => void) => (event: MouseEvent) => {
  event.stopPropagation();
  action();
};

export type DatabaseAction =
  | "createCollection"
  | "stats"
  | "profiler"
  | "files"
  | "relations"
  | "users"
  | "clone"
  | "export"
  | "import"
  | "backups"
  | "compare"
  | "shell"
  | "rename"
  | "delete";

// Databases the server itself depends on: not offered for renaming or deleting.
const SYSTEM_DATABASES = ["admin", "local", "config"];

interface DatabaseMenuItem {
  action: DatabaseAction;
  label: string;
  icon: ReactNode;
  tone?: "danger";
}

// The actions on a database, in groups: in its menu in the sidebar, and in the command palette.
export function databaseMenu(database: string): { heading: string | null; items: DatabaseMenuItem[] }[] {
  const editable = !SYSTEM_DATABASES.includes(database);
  const item = (action: DatabaseAction, label: string, icon: ReactNode, tone?: "danger"): DatabaseMenuItem[] => [
    { action, label, icon, tone },
  ];
  const when = (condition: boolean, items: DatabaseMenuItem[]) => (condition ? items : []);

  return [
    {
      heading: null,
      items: [
        ...when(editable, item("createCollection", "Create collection…", <ListPlus />)),
        ...item("shell", "Open shell", <SquareTerminal />),
      ],
    },
    {
      heading: "Look inside",
      items: [
        ...item("stats", "Statistics", <ChartColumn />),
        ...item("relations", "Relations diagram", <Network />),
        ...item("profiler", "Slow queries", <Timer />),
        ...item("files", "Files (GridFS)", <Files />),
      ],
    },
    {
      heading: "Copy and back up",
      items: [
        ...item("export", "Export database…", <Download />),
        ...when(editable, item("import", "Import into this database…", <Upload />)),
        ...item("clone", "Clone database…", <CopyPlus />),
        ...item("compare", "Compare with another database", <GitCompareArrows />),
        ...item("backups", "Scheduled backups", <DatabaseBackup />),
      ],
    },
    {
      heading: "Manage",
      items: [
        ...item("users", "Users and roles", <Users />),
        ...when(editable, item("rename", "Rename database…", <TextCursorInput />)),
        ...when(editable, item("delete", "Delete database…", <Trash2 />, "danger")),
      ],
    },
  ];
}

interface ExplorerTreeProps {
  explorer: Explorer;
  // Shows only the databases and collections whose name contains it; empty for everything.
  filter: string;
  onEditConnection: (id: string) => void;
  onDeleteConnection: (id: string) => void;
  onImportDatabase: (connectionId: string) => void;
  onCreateDatabase: (connectionId: string) => void;
  onOperations: (connectionId: string) => void;
  onPerformance: (connectionId: string) => void;
  onDatabaseAction: (action: DatabaseAction, connectionId: string, database: string) => void;
  onCollectionAction: (action: CollectionAction, connectionId: string, database: string, collection: CollectionInfo) => void;
}

export type CollectionAction = "rename" | "copy" | "export" | "import" | "delete";

export function ExplorerTree({
  explorer,
  filter,
  onEditConnection,
  onDeleteConnection,
  onImportDatabase,
  onCreateDatabase,
  onOperations,
  onPerformance,
  onDatabaseAction,
  onCollectionAction,
}: ExplorerTreeProps) {
  // The row whose menu is open: a collection, a database (`collection` null), or the connection itself
  // (`database` null too). The position of its button is captured when clicked rather than read from
  // the button later, because the button only exists on screen while its row is hovered.
  const [menu, setMenu] = useState<{
    anchor: DOMRect;
    connectionId: string;
    database: string | null;
    collection: CollectionInfo | null;
  } | null>(null);
  const isMenuOf = (connectionId: string, database: string | null, collection: string | null = null) =>
    menu?.connectionId === connectionId && menu.database === database && (menu.collection?.name ?? null) === collection;

  const menuItem = (icon: ReactNode, label: string, action: () => void, tone?: "danger") => (
    <MenuItem
      icon={icon}
      tone={tone}
      onSelect={() => {
        setMenu(null);
        action();
      }}
    >
      {label}
    </MenuItem>
  );

  const menuButton = (
    label: string,
    connectionId: string,
    database: string | null,
    collection: CollectionInfo | null = null,
  ) => (
    <IconButton
      label={label}
      onClick={(event) => {
        event.stopPropagation();
        setMenu({ anchor: event.currentTarget.getBoundingClientRect(), connectionId, database, collection });
      }}
    >
      <Ellipsis />
    </IconButton>
  );

  const renderMenu = (open: NonNullable<typeof menu>) => {
    const { connectionId, database, collection } = open;

    if (database !== null && collection !== null) {
      const action = (kind: CollectionAction) => () => onCollectionAction(kind, connectionId, database, collection);
      // The server's own collections are only for reading.
      const editable = !SYSTEM_DATABASES.includes(database) && !collection.name.startsWith("system.");

      return (
        <>
          <p className="truncate px-2 py-1 font-mono text-xs text-subtle">{collection.name}</p>
          {menuItem(<SquareArrowOutUpRight />, "Open", () => explorer.openCollection(connectionId, database, collection))}
          {/* Time series collections and views can't be renamed. */}
          {editable &&
            collection.type === "Collection" &&
            menuItem(<TextCursorInput />, "Rename collection…", action("rename"))}
          <div className="my-1 border-t" />
          {editable &&
            collection.type === "Collection" &&
            menuItem(<Upload />, "Import documents…", action("import"))}
          {menuItem(<Download />, "Export documents…", action("export"))}
          {editable && menuItem(<CopyPlus />, "Copy to another collection…", action("copy"))}
          {editable && (
            <>
              <div className="my-1 border-t" />
              {menuItem(
                <Trash2 />,
                collection.type === "View" ? "Delete view…" : "Delete collection…",
                action("delete"),
                "danger",
              )}
            </>
          )}
        </>
      );
    }

    if (database !== null) {
      return (
        <>
          <p className="truncate px-2 py-1 font-mono text-xs text-subtle">{database}</p>
          {databaseMenu(database).map(({ heading, items }) => (
            <Fragment key={heading ?? ""}>
              {heading && <Heading>{heading}</Heading>}
              {items.map(({ action, label, icon, tone }) => (
                <Fragment key={action}>
                  {menuItem(icon, label, () => onDatabaseAction(action, connectionId, database), tone)}
                </Fragment>
              ))}
            </Fragment>
          ))}
        </>
      );
    }

    const status = (explorer.connectionNodes[connectionId] ?? EMPTY_CONNECTION).status;
    const name = explorer.connections.find((connection) => connection.id === connectionId)?.name;

    return (
      <>
        <p className="truncate px-2 py-1 text-xs text-subtle">{name}</p>
        {status === "connected" ? (
          <>
            {menuItem(<DatabaseZap />, "Create database…", () => onCreateDatabase(connectionId))}
            {menuItem(<Upload />, "Import database…", () => onImportDatabase(connectionId))}
            <Heading>Monitor</Heading>
            {menuItem(<Activity />, "Operations in progress", () => onOperations(connectionId))}
            {menuItem(<ChartLine />, "Performance", () => onPerformance(connectionId))}
            <div className="my-1 border-t" />
            {menuItem(<Unplug />, "Disconnect", () => void explorer.disconnect(connectionId))}
          </>
        ) : (
          status !== "connecting" && menuItem(<Plug />, "Connect", () => void explorer.connect(connectionId))
        )}
        {menuItem(<Pencil />, "Edit connection…", () => onEditConnection(connectionId))}
        <div className="my-1 border-t" />
        {menuItem(<Trash2 />, "Delete connection…", () => onDeleteConnection(connectionId), "danger")}
      </>
    );
  };

  // The collection of the active tab is the one marked, whichever of its tabs that is.
  const activeTab = explorer.tabs.find((tab) => tab.id === explorer.activeTabId);

  const query = filter.trim().toLowerCase();
  const matches = (name: string) => name.toLowerCase().includes(query);

  // Filtering reads the collections of every database of the open connections, without opening them.
  const { connectionNodes, databaseNodes, loadCollections } = explorer;
  useEffect(() => {
    if (!query) return;
    for (const [connectionId, node] of Object.entries(connectionNodes)) {
      if (node.status !== "connected") continue;
      for (const database of node.databases) {
        const status = databaseNodes[databaseKey(connectionId, database.name)]?.status;
        if (status === undefined || status === "idle") void loadCollections(connectionId, database.name, false);
      }
    }
  }, [query, connectionNodes, databaseNodes, loadCollections]);

  const renderCollections = (connectionId: string, database: string, collections: CollectionInfo[]) =>
    collections.map((collection) => (
      <Row
        key={collection.name}
        rowKey={`${connectionId}/${database}/${collection.name}`}
        depth={2}
        label={collection.name}
        match={query}
        icon={<CollectionIcon type={collection.type} className="text-muted" />}
        selected={!!activeTab && isTabOf(activeTab, connectionId, database, collection.name)}
        pinned={isMenuOf(connectionId, database, collection.name)}
        actions={menuButton("Collection actions", connectionId, database, collection)}
        onActivate={() => explorer.openCollection(connectionId, database, collection)}
        onMenu={(anchor) => setMenu({ anchor, connectionId, database, collection })}
      />
    ));

  // What a database shows: everything, or under a filter the collections that match, open; a database
  // whose own name matches shows as it is. Null when it doesn't show at all.
  const databaseView = (connectionId: string, name: string) => {
    const databaseNode = databaseNodes[databaseKey(connectionId, name)] ?? EMPTY_DATABASE;
    const open = databaseNode.expanded && databaseNode.status !== "loading";
    if (!query || matches(name)) return { databaseNode, open, collections: databaseNode.collections };

    const found = databaseNode.collections.filter((collection) => matches(collection.name));
    return found.length > 0 ? { databaseNode, open: true, collections: found } : null;
  };

  const renderDatabases = (connectionId: string, node: ConnectionNode) =>
    node.databases.map((database) => {
      const view = databaseView(connectionId, database.name);
      if (!view) return null;
      const { databaseNode, open, collections } = view;

      return (
        <div key={database.name} role="group">
          <Row
            rowKey={`${connectionId}/${database.name}`}
            depth={1}
            label={database.name}
            match={query}
            icon={<Database className="size-3.5 shrink-0 text-muted" />}
            expanded={open}
            busy={databaseNode.status === "loading"}
            pinned={isMenuOf(connectionId, database.name)}
            trailing={database.sizeOnDisk !== null ? formatBytes(database.sizeOnDisk) : undefined}
            actions={
              <>
                {databaseNode.status === "loaded" && (
                  <IconButton
                    label="Refresh collections"
                    onClick={isolated(() => void explorer.loadCollections(connectionId, database.name))}
                  >
                    <RefreshCw />
                  </IconButton>
                )}
                {menuButton("Database actions", connectionId, database.name)}
              </>
            }
            onActivate={() => explorer.toggleDatabase(connectionId, database.name)}
            onMenu={(anchor) => setMenu({ anchor, connectionId, database: database.name, collection: null })}
          />
          {open && databaseNode.error && (
            <Note depth={2} tone="danger">
              {databaseNode.error}
            </Note>
          )}
          {open && databaseNode.status === "loaded" && databaseNode.collections.length === 0 && (
            <Note depth={2}>No collections</Note>
          )}
          {open && renderCollections(connectionId, database.name, collections)}
        </div>
      );
    });

  // Under a filter, a connection shows when its name matches or something in it does, opened.
  const shownConnections = explorer.connections.flatMap((connection) => {
    const node = connectionNodes[connection.id] ?? EMPTY_CONNECTION;
    const connected = node.status === "connected";
    if (!query) return [{ connection, node, open: connected && node.expanded }];

    const inside = connected && node.databases.some((database) => databaseView(connection.id, database.name));
    if (inside) return [{ connection, node, open: true }];
    return matches(connection.name) ? [{ connection, node, open: connected && node.expanded }] : [];
  });

  // The arrows move between rows, Right opens and Left closes or goes up to the row above, as in a
  // file explorer; Home and End go to the first and the last row.
  const tree = useRef<HTMLDivElement>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const rows = () => [...(tree.current?.querySelectorAll<HTMLElement>("[role=treeitem]") ?? [])];

  // Exactly one row is reached with Tab: the one last focused, or the first.
  useLayoutEffect(() => {
    const all = rows();
    const current = all.find((row) => row.dataset.key === focusKey) ?? all[0];
    for (const row of all) row.tabIndex = row === current ? 0 : -1;
  });

  const handleTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = rows();
    const index = all.indexOf(event.target as HTMLElement);
    if (index < 0) return;
    const row = all[index];
    const depth = Number(row.dataset.depth);
    const expanded = row.getAttribute("aria-expanded");
    let next: HTMLElement | undefined;

    if (event.key === "ArrowDown") next = all[index + 1];
    else if (event.key === "ArrowUp") next = all[index - 1];
    else if (event.key === "Home") next = all[0];
    else if (event.key === "End") next = all[all.length - 1];
    else if (event.key === "ArrowRight") {
      if (expanded === "false") row.click();
      else if (expanded === "true") next = all[index + 1];
    } else if (event.key === "ArrowLeft") {
      if (expanded === "true") row.click();
      else next = all.slice(0, index).reverse().find((other) => Number(other.dataset.depth) < depth);
    } else return;

    event.preventDefault();
    next?.focus();
  };

  return (
    <div
      ref={tree}
      role="tree"
      aria-label="Connections"
      className="min-h-0 flex-1 overflow-y-auto pb-2 select-none"
      onKeyDown={handleTreeKeyDown}
      onFocus={(event) => {
        const key = (event.target as HTMLElement).dataset.key;
        if (key) setFocusKey(key);
      }}
    >
      {query && shownConnections.length === 0 && (
        <p className="px-3 py-2 text-xs text-muted">Nothing open matches “{filter.trim()}”.</p>
      )}
      {shownConnections.map(({ connection, node, open }) => {
        const connected = node.status === "connected";

        return (
          <div key={connection.id} role="group">
            <Row
              rowKey={connection.id}
              depth={0}
              label={connection.name}
              match={query}
              badge={<EnvironmentBadge environment={connection.environment} />}
              icon={<StatusDot status={node.status} />}
              expanded={open}
              busy={node.status === "connecting"}
              pinned={isMenuOf(connection.id, null)}
              actions={
                <>
                  {connected && (
                    <IconButton
                      label="Refresh databases"
                      onClick={isolated(() => void explorer.refreshDatabases(connection.id))}
                    >
                      <RefreshCw />
                    </IconButton>
                  )}
                  {menuButton("Connection actions", connection.id, null)}
                </>
              }
              onActivate={() => explorer.toggleConnection(connection.id)}
              onMenu={(anchor) => setMenu({ anchor, connectionId: connection.id, database: null, collection: null })}
            />
            {node.error && (
              <Note depth={1} tone="danger">
                {node.error}
              </Note>
            )}
            {open && node.databases.length === 0 && <Note depth={1}>No databases</Note>}
            {open && renderDatabases(connection.id, node)}
          </div>
        );
      })}

      {menu && (
        <Popover open onOpenChange={(open) => !open && setMenu(null)}>
          <PopoverAnchor virtualRef={{ current: { getBoundingClientRect: () => menu.anchor } }} />
          <PopoverContent role="menu" className="w-64 p-1">
            {renderMenu(menu)}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
