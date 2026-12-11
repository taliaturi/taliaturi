import { ChevronRight, CircleStop, LoaderCircle, Pause, Play, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { connectionName, useWorkspace } from "../../app/workspace";
import { Button } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { mongoApiService, type ServerOperation } from "../../services/mongoApiService";
import { describeOperation, formatSeconds, operationNotes, operationSource, shown } from "./describe";

const REFRESH_MS = 2000;
const MINIMUMS = [
  { seconds: 0, label: "any time" },
  { seconds: 1, label: "over 1 s" },
  { seconds: 5, label: "over 5 s" },
  { seconds: 30, label: "over 30 s" },
];

interface OperationsDialogProps {
  connectionId: string;
  onClose: () => void;
}

const keyOf = (operation: ServerOperation) => JSON.stringify(operation.opid);

// What the server is doing right now, in words, with a way to stop what runs too long.
export function OperationsDialog({ connectionId, onClose }: OperationsDialogProps) {
  const workspace = useWorkspace();
  const [confirm, confirmDialog] = useConfirm();
  const [operations, setOperations] = useState<ServerOperation[] | null>(null);
  const [ownOnly, setOwnOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [includeInternal, setIncludeInternal] = useState(false);
  const [minimum, setMinimum] = useState(0);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [stopping, setStopping] = useState<Set<string>>(new Set());
  const production =
    workspace?.connections.find((connection) => connection.id === connectionId)?.environment === "production";

  const load = useCallback(async () => {
    try {
      const result = await mongoApiService.currentOperations(connectionId);
      setOperations(result.operations);
      setOwnOnly(result.ownOnly);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, "Failed to list the operations in progress"));
    }
  }, [connectionId]);

  useEffect(() => {
    void load();
    if (paused) return;

    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load, paused]);

  const stop = async (operation: ServerOperation) => {
    const approved = await confirm({
      title: "Stop this operation?",
      description: `${describeOperation(operation)}, run by ${operationSource(operation)} for ${formatSeconds(operation.seconds)}. ${
        operation.op === "insert" ||
        operation.op === "update" ||
        operation.op === "remove" ||
        operation.op === "command"
          ? "What it has already written stays written. "
          : ""
      }Whoever started it gets an error.${production ? " This is a production connection." : ""}`,
      confirmLabel: "Stop it",
    });
    if (!approved) return;

    const key = keyOf(operation);
    setStopping((current) => new Set(current).add(key));
    try {
      await mongoApiService.killOperation(connectionId, operation.opid);
      await load();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to stop the operation"));
    } finally {
      setStopping((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const visible = (operations ?? []).filter((operation) => shown(operation, includeInternal, minimum));
  const hidden = (operations?.length ?? 0) - visible.length;

  return (
    <Dialog
      open
      onClose={onClose}
      wide="full"
      title="Operations in progress"
      description={`What ${connectionName(workspace, connectionId)} is doing right now, longest running first.`}
    >
      <div className="space-y-3 px-5 py-4 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="ghost" className="h-7 px-2 text-xs" onClick={() => setPaused(!paused)}>
            {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
            {paused ? "Resume" : "Pause"}
          </Button>
          <span className="text-muted">{paused ? "Paused" : "Refreshed every 2 seconds"}</span>
          <span className="flex-1" />
          <label className="flex items-center gap-1.5 text-muted">
            Running
            <select
              className="h-7 rounded-md border bg-app px-1.5 text-xs text-fg"
              value={minimum}
              onChange={(event) => setMinimum(Number(event.target.value))}
            >
              {MINIMUMS.map((option) => (
                <option key={option.seconds} value={option.seconds}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={includeInternal}
              onChange={(event) => setIncludeInternal(event.target.checked)}
              className="accent-[var(--accent)]"
            />
            MongoDB's own work
          </label>
        </div>

        {ownOnly && (
          <p className="text-muted">
            Only this connection's user's own operations are shown: it may not see those of other users.
          </p>
        )}
        {error && <p className="break-words text-danger">{error}</p>}

        {operations === null && !error ? (
          <p className="flex items-center gap-1.5 text-muted">
            <LoaderCircle className="size-3.5 animate-spin" />
            Asking the server…
          </p>
        ) : (
          <ul className="max-h-[60vh] divide-y overflow-auto rounded-md border">
            {visible.length === 0 && (
              <li className="px-3 py-3 text-muted">
                Nothing is running{hidden > 0 ? ` that matches; ${hidden} more hidden by the filters` : ""}.
              </li>
            )}
            {visible.map((operation) => {
              const key = keyOf(operation);
              const notes = operationNotes(operation);
              const expanded = open.has(key);
              const isStopping = stopping.has(key) || operation.killPending;

              return (
                <li key={key} className="px-3 py-2">
                  <div className="flex items-start gap-2">
                    <button
                      type="button"
                      aria-label={expanded ? "Hide the details" : "Show the details"}
                      onClick={() => toggle(key)}
                      className="mt-0.5 rounded p-0.5 text-subtle hover:bg-hover hover:text-fg"
                    >
                      <ChevronRight className={cn("size-3.5 transition-transform", expanded && "rotate-90")} />
                    </button>
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="flex items-baseline gap-2">
                        <span className="font-medium">{describeOperation(operation)}</span>
                        <span className="truncate text-subtle">{operationSource(operation)}</span>
                        {operation.appName === "Taliaturi" && (
                          <span className="shrink-0 rounded border px-1 text-xs text-muted">this app</span>
                        )}
                      </p>
                      {notes.length > 0 && (
                        <p className="flex flex-wrap gap-x-3">
                          {notes.map((note) => (
                            <span
                              key={note.text}
                              className={cn("flex items-center gap-1", note.warning ? "text-warning" : "text-muted")}
                            >
                              {note.warning && <TriangleAlert className="size-3" />}
                              {note.text}
                            </span>
                          ))}
                        </p>
                      )}
                      {operation.progress && operation.progress.total > 0 && (
                        <div className="h-1 max-w-80 overflow-hidden rounded-full bg-hover">
                          <div
                            className="h-full rounded-full bg-accent"
                            style={{
                              width: `${Math.min((operation.progress.done / operation.progress.total) * 100, 100)}%`,
                            }}
                          />
                        </div>
                      )}
                    </div>
                    <span
                      className={cn("shrink-0 tabular-nums", operation.seconds >= 30 ? "text-warning" : "text-muted")}
                    >
                      {formatSeconds(operation.seconds)}
                    </span>
                    {!operation.internal && (
                      <Button
                        variant="ghost"
                        className="h-6 shrink-0 px-2 text-xs"
                        disabled={isStopping}
                        onClick={() => void stop(operation)}
                      >
                        {isStopping ? (
                          <LoaderCircle className="size-3.5 animate-spin" />
                        ) : (
                          <CircleStop className="size-3.5" />
                        )}
                        {isStopping ? "Stopping…" : "Stop"}
                      </Button>
                    )}
                  </div>
                  {expanded && (
                    <div className="mt-2 ml-6 space-y-1 text-muted">
                      <p>
                        Operation {JSON.stringify(operation.opid)} · {operation.op} on{" "}
                        <span className="font-mono">{operation.ns || "the server"}</span>
                        {operation.description && ` · ${operation.description}`}
                        {operation.client && ` · from ${operation.client}`}
                      </p>
                      {operation.command && (
                        <pre className="max-h-40 overflow-auto rounded border bg-app p-2 font-mono text-xs whitespace-pre-wrap break-all text-fg">
                          {operation.command}
                        </pre>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <div className="flex justify-end border-t px-5 py-3">
        <Button variant="primary" data-close onClick={onClose}>
          Close
        </Button>
      </div>
      {confirmDialog}
    </Dialog>
  );
}
