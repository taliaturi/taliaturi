import { Check, Copy, LoaderCircle, Play, Search, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { Input } from "../../components/ui/field";
import { cn } from "../../lib/cn";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type ConnectionSummary } from "../../services/mongoApiService";
import {
  byDay,
  copyText,
  filterHistory,
  KIND_LABELS,
  parseQueryHistory,
  type HistoryFilter,
  type QueryEntry,
} from "./queryHistory";

const KINDS: { id: HistoryFilter["kind"]; label: string }[] = [
  { id: "all", label: "All" },
  { id: "filter", label: "Filters" },
  { id: "pipeline", label: "Pipelines" },
  { id: "shell", label: "Shell and SQL" },
];

const SHOWN = 300;

interface QueryHistoryDialogProps {
  connections: ConnectionSummary[];
  onOpen: (entry: QueryEntry) => void;
  onClose: () => void;
}

const time = (at: number) => new Date(at).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });

// The queries run on every connection, to find one again and run it where it ran.
export function QueryHistoryDialog({ connections, onOpen, onClose }: QueryHistoryDialogProps) {
  const [confirm, confirmDialog] = useConfirm();
  const [entries, setEntries] = useState<QueryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<HistoryFilter>({ search: "", kind: "all", connectionId: null });
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    mongoApiService
      .listQueryHistory()
      // Newest first, whatever order the file has.
      .then((value) => setEntries(parseQueryHistory(value).sort((a, b) => b.at - a.at)))
      .catch((cause) => setError(errorMessage(cause, "Failed to read the query history")));
  }, []);

  const connectionName = (id: string) => connections.find((connection) => connection.id === id)?.name;
  const shown = entries ? filterHistory(entries, filter) : [];
  // Queries of connections that were removed have nowhere to run.
  const used = connections.filter((connection) => entries?.some((entry) => entry.connectionId === connection.id));

  const remove = (id: string) => {
    setEntries((list) => list && list.filter((entry) => entry.id !== id));
    mongoApiService.removeQuery(id).catch((cause) => setError(errorMessage(cause, "Failed to remove the query")));
  };

  const clear = async () => {
    const approved = await confirm({
      title: "Clear the query history?",
      description: "Every query remembered, on every connection, is forgotten. Saved filters and pipelines stay.",
      confirmLabel: "Clear",
    });
    if (!approved) return;
    setEntries([]);
    mongoApiService.clearQueryHistory().catch((cause) => setError(errorMessage(cause, "Failed to clear the history")));
  };

  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title="Query history"
      description="Filters, pipelines and shell statements run on every connection, the latest first. Open puts a query back where it ran."
    >
      <div className="flex items-center gap-2 border-b px-5 py-2 text-xs">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-subtle" />
          <Input
            aria-label="Search the history"
            placeholder="Search by field, value, collection…"
            value={filter.search}
            onChange={(event) => setFilter({ ...filter, search: event.target.value })}
            className="h-7 pl-7 text-xs"
            autoFocus
          />
        </div>
        <div className="flex rounded-md border p-0.5" role="group" aria-label="Kind">
          {KINDS.map((kind) => (
            <button
              key={kind.id}
              type="button"
              aria-pressed={filter.kind === kind.id}
              onClick={() => setFilter({ ...filter, kind: kind.id })}
              className={cn(
                "rounded px-2 py-0.5 whitespace-nowrap",
                filter.kind === kind.id ? "bg-selected text-fg" : "text-muted hover:text-fg",
              )}
            >
              {kind.label}
            </button>
          ))}
        </div>
        {used.length > 1 && (
          <select
            aria-label="Connection"
            className="h-7 rounded-md border bg-app px-1.5 text-xs"
            value={filter.connectionId ?? ""}
            onChange={(event) => setFilter({ ...filter, connectionId: event.target.value || null })}
          >
            <option value="">Every connection</option>
            {used.map((connection) => (
              <option key={connection.id} value={connection.id}>
                {connection.name}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="h-[60vh] overflow-auto px-2 py-1 text-xs">
        {error && <p className="px-3 py-2 break-words text-danger">{error}</p>}
        {!entries && !error && (
          <p className="flex items-center gap-2 px-3 py-2 text-muted">
            <LoaderCircle className="size-3.5 animate-spin" />
            Reading the history…
          </p>
        )}
        {entries && shown.length === 0 && (
          <p className="px-3 py-2 text-muted">
            {entries.length === 0
              ? "No queries yet. Filters applied to documents, pipelines run in full and shell statements show here."
              : "No query matches."}
          </p>
        )}
        {byDay(shown.slice(0, SHOWN)).map((group, index) => (
          <section key={`${index}:${group.label}`}>
            <h3 className="sticky top-0 bg-elevated px-3 pt-2 pb-1 text-xs font-medium tracking-wide text-subtle uppercase">
              {group.label}
            </h3>
            <ul>
              {group.entries.map((entry) => {
                const connection = connectionName(entry.connectionId);
                return (
                  <li key={entry.id} className="group flex items-start gap-3 rounded px-3 py-1.5 hover:bg-hover">
                    <span className="w-10 shrink-0 pt-px text-subtle tabular-nums">{time(entry.at)}</span>
                    <span className="w-16 shrink-0 pt-px text-muted">{KIND_LABELS[entry.kind]}</span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-muted">
                        {connection ?? "A removed connection"} · {entry.database}
                        {entry.collection && `.${entry.collection}`}
                      </p>
                      <p
                        className={cn(
                          "line-clamp-2 break-all whitespace-pre-wrap",
                          entry.kind === "filter" ? "" : "font-mono text-xs",
                        )}
                        title={entry.text}
                      >
                        {entry.text}
                      </p>
                    </div>
                    <span className="flex shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                      <IconButton
                        label="Copy the query"
                        onClick={() =>
                          void navigator.clipboard
                            ?.writeText(copyText(entry))
                            .then(() => setCopied(entry.id))
                            .catch(() => undefined)
                        }
                      >
                        {copied === entry.id ? <Check /> : <Copy />}
                      </IconButton>
                      <IconButton label="Remove from the history" onClick={() => remove(entry.id)}>
                        <Trash2 />
                      </IconButton>
                      <IconButton
                        label={connection ? "Open where it ran" : "Its connection was removed"}
                        disabled={!connection}
                        onClick={() => onOpen(entry)}
                      >
                        <Play />
                      </IconButton>
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        {shown.length > SHOWN && (
          <p className="px-3 py-2 text-muted">
            The latest {SHOWN} of {shown.length.toLocaleString(LOCALE)} are shown: search to find older ones.
          </p>
        )}
      </div>

      <div className="flex items-center justify-between border-t px-5 py-2 text-xs text-muted">
        <span>{entries ? `${entries.length.toLocaleString(LOCALE)} remembered, up to 1,000` : ""}</span>
        <Button variant="ghost" className="h-7 text-xs" disabled={!entries?.length} onClick={() => void clear()}>
          <Trash2 className="size-3.5" />
          Clear history
        </Button>
      </div>
      {confirmDialog}
    </Dialog>
  );
}
