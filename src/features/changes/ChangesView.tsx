import { listen } from "@tauri-apps/api/event";
import { ChevronRight, CircleStop, Eraser, LoaderCircle, Play, Radio } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/cn";
import { errorMessage, LOCALE } from "../../lib/format";
import { formatShell } from "../../lib/shellSyntax";
import { mongoApiService } from "../../services/mongoApiService";
import { countByOperation, describeUpdate, ends, keyText, KEPT, OPERATIONS, withChange, type Change } from "./changes";

const CHANGE_EVENT = "collection-change";
const STOPPED_EVENT = "collection-watch-stopped";

interface ChangesViewProps {
  connectionId: string;
  database: string;
  collection: string;
}

type Status =
  | { state: "idle" }
  | { state: "starting" }
  | { state: "watching"; since: number }
  | { state: "stopped"; error: string | null };

const TONES: Record<string, string> = {
  insert: "text-accent",
  update: "text-[var(--syn-number)]",
  replace: "text-[var(--syn-keyword)]",
  delete: "text-danger",
};

const time = (at: number | null) =>
  at === null
    ? ""
    : new Date(at).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function ChangeRow({ change }: { change: Change }) {
  const [open, setOpen] = useState(false);
  const update = describeUpdate(change);

  return (
    <li className="border-b">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-hover"
      >
        <ChevronRight
          className={cn(
            "mt-0.5 size-3 shrink-0 text-subtle transition-transform",
            open && "rotate-90",
            !change.fullDocument && "invisible",
          )}
        />
        <span className="w-16 shrink-0 text-subtle tabular-nums">{time(change.at)}</span>
        <span className={cn("w-14 shrink-0 font-medium", TONES[change.operation] ?? "text-muted")}>
          {change.operation}
        </span>
        <span className="min-w-0 flex-1">
          <span className="font-mono">{keyText(change)}</span>
          {update.length > 0 && (
            <span className="block truncate font-mono text-muted" title={update.join("\n")}>
              {update.join(", ")}
            </span>
          )}
        </span>
      </button>
      {open && change.fullDocument && (
        <pre className="mx-3 mb-2 max-h-64 overflow-auto rounded border bg-app p-2 font-mono text-xs leading-snug whitespace-pre-wrap break-all">
          {formatShell(change.fullDocument)}
        </pre>
      )}
    </li>
  );
}

// The changes made to a collection while it is watched, by any application, the newest first.
export function ChangesView({ connectionId, database, collection }: ChangesViewProps) {
  const [status, setStatus] = useState<Status>({ state: "idle" });
  const [changes, setChanges] = useState<Change[]>([]);
  const [operations, setOperations] = useState<string[]>([]);
  const [fullDocument, setFullDocument] = useState(true);
  const watchId = useRef<string | null>(null);

  // Events of this view's watch only: other tabs may watch other collections.
  useEffect(() => {
    const changed = listen<Change>(CHANGE_EVENT, (event) => {
      if (event.payload.watchId !== watchId.current) return;
      setChanges((list) => withChange(list, event.payload));
      if (ends(event.payload)) setStatus({ state: "stopped", error: null });
    }).catch(() => null);
    const stopped = listen<{ watchId: string; error: string | null }>(STOPPED_EVENT, (event) => {
      if (event.payload.watchId !== watchId.current) return;
      watchId.current = null;
      setStatus({ state: "stopped", error: event.payload.error });
    }).catch(() => null);

    return () => {
      void changed.then((unlisten) => unlisten?.());
      void stopped.then((unlisten) => unlisten?.());
      // Closing the tab stops the watch.
      if (watchId.current) void mongoApiService.stopWatch(watchId.current).catch(() => undefined);
    };
  }, []);

  const start = async () => {
    const id = crypto.randomUUID();
    watchId.current = id;
    setStatus({ state: "starting" });
    try {
      await mongoApiService.watchCollection(connectionId, database, collection, id, operations, fullDocument);
      setStatus({ state: "watching", since: Date.now() });
    } catch (cause) {
      watchId.current = null;
      setStatus({ state: "stopped", error: errorMessage(cause, "Failed to watch the changes") });
    }
  };

  const stop = () => {
    if (watchId.current) void mongoApiService.stopWatch(watchId.current).catch(() => undefined);
    watchId.current = null;
    setStatus({ state: "stopped", error: null });
  };

  const watching = status.state === "watching" || status.state === "starting";
  const counts = countByOperation(changes);
  // No operation chosen means all of them; a click leaves one out or brings it back, never all out.
  const toggle = (operation: string) => {
    const current = operations.length === 0 ? OPERATIONS.map((option) => option.id as string) : operations;
    const next = current.includes(operation) ? current.filter((other) => other !== operation) : [...current, operation];
    if (next.length === 0) return;
    setOperations(next.length === OPERATIONS.length ? [] : next);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-panel px-3 py-1.5">
        <div className="flex gap-1" role="group" aria-label="Operations to watch">
          {OPERATIONS.map((operation) => (
            <button
              key={operation.id}
              type="button"
              disabled={watching}
              aria-pressed={operations.length === 0 || operations.includes(operation.id)}
              onClick={() => toggle(operation.id)}
              className={cn(
                "rounded border px-1.5 py-0.5 disabled:opacity-60",
                operations.length === 0 || operations.includes(operation.id) ? "bg-selected text-fg" : "text-muted",
              )}
            >
              {operation.label}
            </button>
          ))}
        </div>
        <label className="flex cursor-pointer items-center gap-1.5 text-muted">
          <input
            type="checkbox"
            checked={fullDocument}
            disabled={watching}
            onChange={(event) => setFullDocument(event.target.checked)}
            className="accent-[var(--accent)]"
          />
          Whole document after updates
        </label>
        <span className="min-w-0 flex-1 truncate text-muted" role="status">
          {status.state === "watching" && (
            <span className="flex items-center gap-1.5">
              <Radio className="size-3.5 animate-pulse text-accent" />
              Watching since {time(status.since)}
            </span>
          )}
          {status.state === "stopped" && status.error && <span className="text-danger">{status.error}</span>}
          {status.state === "stopped" && !status.error && "Stopped."}
        </span>
        <Button
          variant="ghost"
          className="h-7 px-2 text-xs"
          disabled={changes.length === 0}
          onClick={() => setChanges([])}
        >
          <Eraser className="size-3.5" />
          Clear
        </Button>
        {watching ? (
          <Button className="h-7 text-xs" onClick={stop}>
            {status.state === "starting" ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : (
              <CircleStop className="size-3.5" />
            )}
            Stop
          </Button>
        ) : (
          <Button variant="primary" className="h-7 text-xs" onClick={() => void start()}>
            <Play className="size-3.5" />
            Watch
          </Button>
        )}
      </div>

      {changes.length > 0 && (
        <p className="shrink-0 border-b px-3 py-1 text-muted">
          {Object.entries(counts)
            .map(([operation, count]) => `${count.toLocaleString(LOCALE)} ${operation}${count === 1 ? "" : "s"}`)
            .join(" · ")}
          {changes.length >= KEPT && ` · the latest ${KEPT} are kept`}
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {changes.length === 0 ? (
          <p className="p-4 text-muted">
            {watching
              ? "Waiting for changes: they appear here as any application writes to the collection."
              : "Watch shows every insert, update, replace and delete made to the collection from now on, by any application. What it sees is also kept in each document's history. It needs a replica set or a sharded cluster."}
          </p>
        ) : (
          <ul>
            {changes.map((change, index) => (
              <ChangeRow key={`${changes.length - index}`} change={change} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
