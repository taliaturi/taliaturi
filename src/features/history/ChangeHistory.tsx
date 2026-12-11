import { History, Redo2, RefreshCw, Undo2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { announceChange, useCollectionChanges } from "../../lib/collectionEvents";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type Change, type EJson } from "../../services/mongoApiService";
import { ChipValue } from "../documents/FilterBar";
import { describeChange, formatAgo } from "./changeText";

const SOURCE = "history";
const LIMIT = 200;

interface ChangeHistoryProps {
  connectionId: string;
  database: string;
  collection: string;
  // A production connection whose writes are locked: nothing can be undone.
  locked?: boolean;
  // A production connection: every undo asks first.
  confirmWrites?: boolean;
}

function Value({ value }: { value: EJson | null }) {
  return value === null ? <span className="text-subtle">—</span> : <ChipValue value={value} />;
}

// The changes made to a collection from this application, newest first, each with a way to undo it.
export function ChangeHistory({ connectionId, database, collection, locked = false, confirmWrites = false }: ChangeHistoryProps) {
  const [confirm, confirmDialog] = useConfirm();
  const ref = { connectionId, database, collection };
  const [changes, setChanges] = useState<Change[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The change being undone, while it is.
  const [undoing, setUndoing] = useState<string | null>(null);
  // What the latest undo could not put back.
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(() => {
    mongoApiService
      .listChanges(connectionId, database, collection, LIMIT)
      .then((next) => {
        setChanges(next);
        setError(null);
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to read the change history")));
  }, [connectionId, database, collection]);

  useEffect(load, [load]);
  useCollectionChanges(ref, SOURCE, load);

  // Undoes a change, or makes again one that was undone.
  const undo = async (change: Change, again = false) => {
    const approved =
      !confirmWrites ||
      (await confirm({
        title: "Change production data?",
        description: `${again ? "Redo" : "Undo"} "${describeChange(change)}" in ${database}.${collection}, on a production connection.`,
        confirmLabel: "Apply on production",
      }));
    if (!approved) return;

    setUndoing(change.id);

    setNote(null);

    (again ? mongoApiService.redoChange(change.id) : mongoApiService.undoChange(change.id))
      .then((undone) => {
        setNote(undone.note ?? null);
        announceChange(ref, SOURCE);
        load();
      })
      .catch((cause) => setError(errorMessage(cause, again ? "Failed to redo" : "Failed to undo")))
      .finally(() => setUndoing(null));
  };

  // The changes still in place from `change` on, newest first: what going back to before it undoes.
  const since = (change: Change) => {
    const all = changes ?? [];
    return all
      .slice(0, all.indexOf(change) + 1)
      .filter((other) => other.undoneAt === null && !(other.kind === "bulkChange" && other.before === null));
  };

  // Undoes a change and every later one, the newest first, stopping at the first that can't be undone.
  const goBack = async (change: Change) => {
    const undoing = since(change);
    const approved = await confirm({
      title: `Undo ${undoing.length} changes?`,
      description: `${database}.${collection} goes back to how it was before "${describeChange(change)}" (${new Date(change.at).toLocaleString(LOCALE)}): the changes made since are undone, the latest first.${confirmWrites ? " This is a production connection." : ""} Each one can be made again.`,
      confirmLabel: confirmWrites ? "Undo on production" : "Undo them",
    });
    if (!approved) return;

    setUndoing(change.id);
    setNote(null);
    let done = 0;
    try {
      for (const next of undoing) {
        await mongoApiService.undoChange(next.id);
        done += 1;
      }
    } catch (cause) {
      setError(`${done} of ${undoing.length} undone. ${errorMessage(cause, "Failed to undo")}`);
    } finally {
      setUndoing(null);
      announceChange(ref, SOURCE);
      load();
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-auto p-4">
      {confirmDialog}
      <div className="mb-3 flex max-w-5xl items-center gap-2">
        <p className="flex-1 text-xs text-muted">
          Changes made to these documents from Taliaturi on this computer. An undo goes through only if nothing has
          changed the same value since.
        </p>
        <IconButton label="Refresh" onClick={load}>
          <RefreshCw />
        </IconButton>
      </div>

      {error && (
        <p role="alert" className="mb-3 max-w-5xl rounded-md bg-danger/10 px-3 py-2 text-xs break-words text-danger">
          {error}
        </p>
      )}

      {note && (
        <p role="status" className="mb-3 max-w-5xl rounded-md bg-danger/10 px-3 py-2 text-xs break-words text-danger">
          {note}
        </p>
      )}

      {changes && changes.length === 0 && (
        <p className="max-w-5xl rounded-lg border bg-panel p-6 text-center text-muted">
          No changes made from Taliaturi to this collection yet.
        </p>
      )}

      {changes && changes.length > 0 && (
        <table className="w-full max-w-5xl border-separate border-spacing-0 rounded-lg border bg-panel text-xs">
          <thead>
            <tr className="text-left text-muted">
              {["When", "Document", "What", "Before", "After", ""].map((heading) => (
                <th key={heading} className="border-b px-3 py-2 font-medium">
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {changes.map((change) => (
              <tr key={change.id} className={change.undoneAt === null ? undefined : "text-subtle"}>
                <td className="border-b px-3 py-1.5 whitespace-nowrap" title={new Date(change.at).toLocaleString(LOCALE)}>
                  {formatAgo(change.at)}
                </td>
                <td className="max-w-48 truncate border-b px-3 py-1.5 font-mono">
                  {change.kind === "bulkChange" ? <span className="text-subtle">several</span> : <ChipValue value={change.documentId} />}
                </td>
                <td className="border-b px-3 py-1.5 font-mono">{describeChange(change)}</td>
                <td className="max-w-56 truncate border-b px-3 py-1.5 font-mono">
                  <Value value={change.kind === "bulkChange" ? null : change.before} />
                </td>
                <td className="max-w-56 truncate border-b px-3 py-1.5 font-mono">
                  <Value value={change.kind === "bulkChange" ? null : change.after} />
                </td>
                <td className="border-b px-3 py-1 text-right whitespace-nowrap">
                  {change.undoneAt === null && change.kind === "bulkChange" && change.before === null ? (
                    <span className="text-subtle" title="It changed more than 10,000 documents">
                      Can't be undone
                    </span>
                  ) : change.undoneAt === null ? (
                    <span className="flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        className="h-6 px-2 text-xs"
                        disabled={undoing !== null || locked}
                        title={locked ? "Writes are locked on this production connection" : undefined}
                        onClick={() => void undo(change)}
                      >
                        <Undo2 className="size-3.5" />
                        {undoing === change.id ? "Undoing…" : "Undo"}
                      </Button>
                      {since(change).length > 1 && (
                        <IconButton
                          label={`Back to before this: undo it and ${since(change).length === 2 ? "the later change" : `the ${since(change).length - 1} later changes`}`}
                          className="size-6"
                          disabled={undoing !== null || locked}
                          onClick={() => void goBack(change)}
                        >
                          <History />
                        </IconButton>
                      )}
                    </span>
                  ) : (
                    <span className="flex items-center justify-end gap-2">
                      <span title={new Date(change.undoneAt).toLocaleString(LOCALE)}>Undone {formatAgo(change.undoneAt)}</span>
                      <Button
                        variant="ghost"
                        className="h-6 px-2 text-xs text-fg"
                        disabled={undoing !== null || locked}
                        title={locked ? "Writes are locked on this production connection" : "Make this change again"}
                        onClick={() => void undo(change, true)}
                      >
                        <Redo2 className="size-3.5" />
                        {undoing === change.id ? "Redoing…" : "Redo"}
                      </Button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
