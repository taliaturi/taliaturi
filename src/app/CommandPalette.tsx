import { Command } from "cmdk";
import { ArrowUpCircle, Bookmark, Clock, Database, RotateCcw, Settings, ZoomIn, ZoomOut, Scan, History, Moon, Plug, Plus, Search, Sun, Unplug } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { describeState, parseAllSavedFilters, type SavedFilterLocation } from "../features/documents/savedFilters";
import { CollectionIcon } from "../features/explorer/ExplorerTree";
import { databaseKey, type Explorer } from "../features/explorer/useExplorer";
import { setDateZone, useDateZone } from "../lib/dates";
import { zoom } from "../lib/zoom";
import type { Theme } from "../lib/theme";
import type { TabCommand } from "./commands";
import { setReopenTabs, useReopenTabsSetting } from "../features/explorer/reopenTabs";
import { mongoApiService } from "../services/mongoApiService";
import { paletteScore } from "./paletteFilter";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  explorer: Explorer;
  theme: Theme;
  onToggleTheme: () => void;
  onNewConnection: () => void;
  onQueryHistory: () => void;
  onSettings: () => void;
  onCheckUpdates: () => void;
  // The commands on what the open tab shows, first.
  groups: PaletteGroup[];
}

export interface PaletteGroup {
  heading: string;
  commands: TabCommand[];
}

// An item of the palette: `value` is the text it is found by.
interface Entry {
  key: string;
  value: string;
  icon: ReactNode;
  label: ReactNode;
  action: () => void;
}

interface EntryGroup {
  heading: string;
  entries: Entry[];
}

const groupClass =
  "px-1.5 pb-1.5 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-subtle [&_[cmdk-group-heading]]:uppercase";

export function CommandPalette({
  open,
  onOpenChange,
  explorer,
  theme,
  onToggleTheme,
  onNewConnection,
  onQueryHistory,
  onSettings,
  onCheckUpdates,
  groups,
}: CommandPaletteProps) {
  const [savedFilters, setSavedFilters] = useState<SavedFilterLocation[]>([]);
  const [search, setSearch] = useState("");
  const zone = useDateZone();
  const reopenTabs = useReopenTabsSetting();

  // Read each time the palette opens, so filters saved a moment ago are there.
  useEffect(() => {
    if (!open) return;

    setSearch("");
    let cancelled = false;

    mongoApiService
      .listCollectionFilters()
      .then((value) => {
        if (!cancelled) setSavedFilters(parseAllSavedFilters(value));
      })
      .catch(() => {
        // The palette still works without them; the Saved menu of a collection reports storage problems.
        if (!cancelled) setSavedFilters([]);
      });

    return () => {
      cancelled = true;
    };
  }, [open]);

  const run = (action: () => void) => () => {
    onOpenChange(false);
    action();
  };

  const item = (key: string, value: string, icon: ReactNode, label: ReactNode, action: () => void): Entry => ({
    key,
    value,
    icon,
    label,
    action,
  });

  // `heading` names the group of an item shown among the best matches, where the groups are gone.
  const render = (entry: Entry, heading?: string) => (
    <Command.Item
      key={entry.key}
      value={entry.key}
      onSelect={run(entry.action)}
      className="flex h-8 cursor-pointer items-center gap-2 rounded px-2 text-fg data-[selected=true]:bg-selected [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted"
    >
      {entry.icon}
      {entry.label}
      {heading && <span className="ml-auto shrink-0 pl-2 text-xs text-subtle">{heading}</span>}
    </Command.Item>
  );

  const connected = explorer.connections.filter(
    (connection) => explorer.connectionNodes[connection.id]?.status === "connected",
  );

  const collectionItems = connected.flatMap((connection) =>
    explorer.connectionNodes[connection.id].databases.flatMap((database) =>
      (explorer.databaseNodes[databaseKey(connection.id, database.name)]?.collections ?? []).map((collection) =>
        item(
          `collection:${connection.id}/${database.name}/${collection.name}`,
          `${collection.name} ${database.name} ${connection.name}`,
          <CollectionIcon type={collection.type} />,
          <>
            <span className="truncate">{collection.name}</span>
            <span className="truncate text-xs text-subtle">
              {connection.name} / {database.name}
            </span>
          </>,
          () => explorer.openCollection(connection.id, database.name, collection),
        ),
      ),
    ),
  );

  const databaseItems = connected.flatMap((connection) =>
    explorer.connectionNodes[connection.id].databases.map((database) =>
      item(
        `database:${connection.id}/${database.name}`,
        `${database.name} ${connection.name} database`,
        <Database />,
        <>
          <span className="truncate">{database.name}</span>
          <span className="truncate text-xs text-subtle">{connection.name}</span>
        </>,
        () => void explorer.loadCollections(connection.id, database.name),
      ),
    ),
  );

  const connectionName = (id: string) => explorer.connections.find((connection) => connection.id === id)?.name;

  const savedFilterItems = savedFilters.flatMap(({ connectionId, database, collection, filter }) => {
    const connection = connectionName(connectionId);
    // Filters of a connection that no longer exists have nowhere to open.
    if (!connection) return [];

    return [
      item(
        `filter:${connectionId}/${database}/${collection}/${filter.id}`,
        `${filter.name} ${collection} ${database} ${connection} saved filter`,
        <Bookmark />,
        <>
          <span className="shrink-0 truncate">{filter.name}</span>
          <span className="truncate text-xs text-subtle">
            {connection} / {database}.{collection} · {describeState(filter.state)}
          </span>
        </>,
        () => void explorer.openSavedFilter(connectionId, database, collection, filter.state),
      ),
    ];
  });

  const tabGroups: EntryGroup[] = groups.map(({ heading, commands }) => ({
    heading,
    entries: commands.map((command) =>
      item(
        `${heading}:${command.id}`,
        `${command.label} ${command.keywords ?? ""} ${heading}`,
        command.icon,
        <>
          <span className="flex-1 truncate">{command.label}</span>
          {command.shortcut && <kbd className="font-sans text-xs text-subtle">{command.shortcut}</kbd>}
        </>,
        command.run,
      ),
    ),
  }));
  const connectionItems = explorer.connections.map((connection) =>
    explorer.connectionNodes[connection.id]?.status === "connected"
      ? item(
          `connection:${connection.id}`,
          `Disconnect ${connection.name}`,
          <Unplug />,
          <span className="truncate">Disconnect {connection.name}</span>,
          () => void explorer.disconnect(connection.id),
        )
      : item(
          `connection:${connection.id}`,
          `Connect ${connection.name}`,
          <Plug />,
          <span className="truncate">Connect {connection.name}</span>,
          () => void explorer.connect(connection.id),
        ),
  );
  const actionItems: Entry[] = [
    item("action:new", "New connection", <Plus />, "New connection", onNewConnection),
    item(
      "action:settings",
      "Settings preferences options theme dates zoom shortcuts keyboard",
      <Settings />,
      <>
        <span className="flex-1 truncate">Settings</span>
        <kbd className="font-sans text-xs text-subtle">Ctrl ,</kbd>
      </>,
      onSettings,
    ),
    item(
      "action:updates",
      "Check for updates new version upgrade install",
      <ArrowUpCircle />,
      "Check for updates",
      onCheckUpdates,
    ),
    item(
      "action:history",
      "Query history queries run recent",
      <History />,
      "Query history",
      onQueryHistory,
    ),
    item(
      "action:theme",
      "Toggle theme light dark",
      theme === "dark" ? <Sun /> : <Moon />,
      theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
      onToggleTheme,
    ),
    item(
      "action:dates",
      "Dates time zone UTC local",
      <Clock />,
      zone === "utc" ? "Show dates in local time" : "Show dates in UTC",
      () => setDateZone(zone === "utc" ? "local" : "utc"),
    ),
    ...(
      [
        ["in", "Zoom in", "bigger larger text size", <ZoomIn />, "Ctrl +", 1],
        ["out", "Zoom out", "smaller text size", <ZoomOut />, "Ctrl −", -1],
        ["reset", "Actual size", "zoom reset normal text size", <Scan />, "Ctrl 0", 0],
      ] as const
    ).map(([id, label, keywords, icon, keys, step]) =>
      item(
        `action:zoom-${id}`,
        `${label} ${keywords}`,
        icon,
        <>
          <span className="flex-1 truncate">{label}</span>
          <kbd className="font-sans text-xs text-subtle">{keys}</kbd>
        </>,
        () => zoom(step),
      ),
    ),
    item(
      "action:reopen",
      "Reopen tabs at startup restore session",
      <RotateCcw />,
      reopenTabs ? "Stop reopening tabs at startup" : "Reopen tabs at startup",
      () => setReopenTabs(!reopenTabs),
    ),
  ];
  const entryGroups: EntryGroup[] = [
    ...tabGroups,
    { heading: "Saved filters", entries: savedFilterItems },
    { heading: "Collections", entries: collectionItems },
    { heading: "Databases", entries: databaseItems },
    { heading: "Connections", entries: connectionItems },
    { heading: "Actions", entries: actionItems },
  ].filter((group) => group.entries.length > 0);

  // cmdk sorts the items within each group but leaves the groups where they are, so a command of the open tab
  // that barely matches came before the collection named by what was typed. While something is typed, the
  // items are one list, best match first.
  const matches = search.trim()
    ? entryGroups
        .flatMap(({ heading, entries }) =>
          entries.map((entry) => ({ entry, heading, score: paletteScore(entry.value, search) })),
        )
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score)
    : null;

  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Command palette"
      shouldFilter={false}
      overlayClassName="fixed inset-0 z-40 bg-overlay"
      contentClassName="fixed top-[18%] left-1/2 z-50 w-[560px] max-w-[calc(100vw-32px)] -translate-x-1/2 overflow-hidden rounded-lg border bg-elevated shadow-2xl focus:outline-none"
    >
      <div className="flex items-center gap-2 border-b px-3">
        <Search className="size-4 shrink-0 text-subtle" />
        <Command.Input
          value={search}
          onValueChange={setSearch}
          placeholder="Type a command, or the name of a collection or saved filter…"
          className="h-11 w-full bg-transparent text-sm text-fg placeholder:text-subtle focus-visible:outline-none"
        />
      </div>
      <Command.List className="max-h-[360px] overflow-y-auto pt-1.5">
        <Command.Empty className="px-4 py-6 text-center text-muted">No results.</Command.Empty>

        {matches ? (
          <Command.Group className={groupClass}>{matches.map(({ entry, heading }) => render(entry, heading))}</Command.Group>
        ) : (
          entryGroups.map(({ heading, entries }) => (
            <Command.Group key={heading} heading={heading} className={groupClass}>
              {entries.map((entry) => render(entry))}
            </Command.Group>
          ))
        )}
      </Command.List>
    </Command.Dialog>
  );
}
