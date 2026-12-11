import { Plus, Settings, Table2 } from "lucide-react";
import { Button } from "../components/ui/button";
import { EnvironmentBadge } from "../features/connections/environment";
import { useRecentCollections } from "../features/explorer/recentCollections";
import type { Explorer } from "../features/explorer/useExplorer";
import { LOCALE } from "../lib/format";

interface HomeScreenProps {
  explorer: Explorer;
  onNewConnection: () => void;
  onSettings: () => void;
}

// "just now", "5 min ago", "3 h ago", "yesterday", or the date.
export function timeAgo(when: number, now = Date.now()): string {
  const minutes = Math.floor((now - when) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  if (hours < 48) return "yesterday";
  return new Date(when).toLocaleDateString(LOCALE, { day: "numeric", month: "short" });
}

function Kbd({ children }: { children: string }) {
  return <kbd className="rounded border bg-app px-1 font-sans text-xs text-subtle">{children}</kbd>;
}

// What shows while no tab is open: the way back to the collections used last, or the first steps.
export function HomeScreen({ explorer, onNewConnection, onSettings }: HomeScreenProps) {
  const recent = useRecentCollections();
  const connectionOf = (id: string) => explorer.connections.find((connection) => connection.id === id);
  // Collections of connections deleted since are left out.
  const shown = recent.filter((entry) => connectionOf(entry.connectionId));
  const noConnections = explorer.connections.length === 0;
  const anyConnected = explorer.connections.some(
    (connection) => explorer.connectionNodes[connection.id]?.status === "connected",
  );

  return (
    <div className="flex flex-1 flex-col items-center overflow-y-auto p-8 select-none">
      <div className="my-auto w-full max-w-md space-y-6">
        <div className="text-center">
          <h1 className="text-lg font-semibold">Taliaturi</h1>
          <p className="mt-1 text-muted">
            {noConnections
              ? "Add a connection to start exploring your databases."
              : shown.length > 0
                ? "Go on where you left off, or open a collection from the sidebar."
                : anyConnected
                  ? "Open a collection from the sidebar."
                  : "Connect to a server in the sidebar, then open a collection."}
          </p>
        </div>

        {noConnections && (
          <div className="flex justify-center">
            <Button variant="primary" onClick={onNewConnection}>
              <Plus className="size-3.5" />
              New connection
            </Button>
          </div>
        )}

        {shown.length > 0 && (
          <section>
            <h2 className="mb-2 text-xs font-semibold tracking-wide text-muted uppercase">Recent collections</h2>
            <ul className="overflow-hidden rounded-lg border bg-panel">
              {shown.map((entry) => {
                const connection = connectionOf(entry.connectionId)!;
                return (
                  <li
                    key={`${entry.connectionId}/${entry.database}/${entry.collection}`}
                    className="border-b last:border-b-0"
                  >
                    <button
                      type="button"
                      title={`Open ${entry.database}.${entry.collection}, connecting first if needed`}
                      onClick={() =>
                        void explorer.openSavedFilter(entry.connectionId, entry.database, entry.collection)
                      }
                      className="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-hover"
                    >
                      <Table2 className="size-3.5 shrink-0 text-muted" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{entry.collection}</span>
                        <span className="flex items-center gap-1.5 text-xs text-muted">
                          <span className="truncate">
                            {connection.name} / {entry.database}
                          </span>
                          <EnvironmentBadge environment={connection.environment} />
                        </span>
                      </span>
                      <span className="shrink-0 text-xs text-subtle">{timeAgo(entry.openedAt)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <p className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-subtle">
          <span>
            <Kbd>Ctrl K</Kbd> commands and search
          </span>
          <button type="button" onClick={onSettings} className="flex items-center gap-1 hover:text-fg">
            <Settings className="size-3.5" />
            Settings <Kbd>Ctrl ,</Kbd>
          </button>
        </p>
      </div>
    </div>
  );
}
