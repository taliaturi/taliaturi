import { CircleCheck, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { connectionName, useWorkspace } from "../../app/workspace";
import { Button } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { announceChange } from "../../lib/collectionEvents";
import { errorMessage, LOCALE } from "../../lib/format";
import {
  mongoApiService,
  type CollectionInfo,
  type CopyProgress,
  type CopySummary,
  type EJson,
  type OnConflict,
} from "../../services/mongoApiService";
import { ChipValue } from "../documents/FilterBar";
import { useUnsavedWork } from "../../app/unsaved";
import { useJob } from "../activity/jobs";

// Which documents of the collection to copy.
export type CopyScope =
  | { kind: "collection" }
  // `count` is how many match, when known.
  | { kind: "filter"; filter: string; count: number | null }
  | { kind: "document"; id: EJson };

type Names<T> = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; items: T[] };

type Phase =
  | { kind: "choosing" }
  | { kind: "running"; progress: CopyProgress | null; cancelling: boolean }
  | { kind: "done"; summary: CopySummary; target: Target };

interface Target {
  connectionId: string;
  database: string;
  collection: string;
}

const SELECT = "h-8 w-full rounded-md border bg-app px-2 text-xs text-fg";

const plural = (count: number, noun: string, many = `${noun}s`) =>
  `${count.toLocaleString(LOCALE)} ${count === 1 ? noun : many}`;

interface CopyDocumentsDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  scope: CopyScope;
  onClose: () => void;
}

// Copies documents, a filter's result or a whole collection, to a collection of any connection.
export function CopyDocumentsDialog({ connectionId, database, collection, scope, onClose }: CopyDocumentsDialogProps) {
  const workspace = useWorkspace();
  const [confirm, confirmDialog] = useConfirm();
  const connections = workspace?.connections ?? [];
  const ensureConnected = workspace?.ensureConnected;
  const operationId = useRef(crypto.randomUUID());

  const [targetConnection, setTargetConnection] = useState(connectionId);
  const [targetDatabase, setTargetDatabase] = useState(database);
  const [targetCollection, setTargetCollection] = useState(`${collection}_copy`);
  const [onConflict, setOnConflict] = useState<OnConflict>("skip");
  const [copyIndexes, setCopyIndexes] = useState(scope.kind === "collection");
  const [databases, setDatabases] = useState<Names<string>>({ status: "loading" });
  const [collections, setCollections] = useState<Names<CollectionInfo>>({ status: "ready", items: [] });
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "choosing" });
  useUnsavedWork(phase.kind === "running" ? "a copy in progress" : null);
  useJob(
    phase.kind === "running"
      ? {
          title: `Copy of ${collection}`,
          detail: phase.progress
            ? `${phase.progress.done.toLocaleString(LOCALE)} of ${phase.progress.total.toLocaleString(LOCALE)} documents`
            : "Starting…",
          share: phase.progress?.total ? phase.progress.done / phase.progress.total : null,
        }
      : null,
  );

  // Another connection usually means the same place there; here, a collection beside the source.
  const chooseConnection = (id: string) => {
    setTargetConnection(id);
    setTargetDatabase(database);
    setTargetCollection(id === connectionId ? `${collection}_copy` : collection);
  };

  useEffect(() => {
    let cancelled = false;
    setDatabases({ status: "loading" });

    (async () => {
      try {
        if (ensureConnected && !(await ensureConnected(targetConnection))) {
          throw new Error("Could not connect. The connection shows why in the sidebar.");
        }
        const items = (await mongoApiService.getDatabases(targetConnection)).map((info) => info.name);
        if (!cancelled) setDatabases({ status: "ready", items });
      } catch (cause) {
        if (!cancelled) setDatabases({ status: "error", message: errorMessage(cause, "Failed to list the databases") });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [targetConnection, ensureConnected]);

  const databaseName = targetDatabase.trim();
  const collectionName = targetCollection.trim();
  const databaseExists = databases.status === "ready" && databases.items.includes(databaseName);

  useEffect(() => {
    if (!databaseExists) {
      setCollections({ status: "ready", items: [] });
      return;
    }

    let cancelled = false;
    setCollections({ status: "loading" });

    mongoApiService
      .getCollections(targetConnection, databaseName)
      .then((items) => !cancelled && setCollections({ status: "ready", items }))
      .catch(
        (cause) =>
          !cancelled &&
          setCollections({ status: "error", message: errorMessage(cause, "Failed to list the collections") }),
      );

    return () => {
      cancelled = true;
    };
  }, [targetConnection, databaseName, databaseExists]);

  const existing =
    collections.status === "ready" ? collections.items.find((item) => item.name === collectionName) : undefined;
  const isSource = targetConnection === connectionId && databaseName === database && collectionName === collection;
  const isView = existing?.type === "View";
  const ready = databases.status === "ready" && collections.status === "ready";
  const canCopy = ready && !!databaseName && !!collectionName && !isSource && !isView;
  const production = connections.find((connection) => connection.id === targetConnection)?.environment === "production";

  const run = async () => {
    const target = { connectionId: targetConnection, database: databaseName, collection: collectionName };
    setError(null);
    setPhase({ kind: "running", progress: null, cancelling: false });

    try {
      const summary = await mongoApiService.copyDocuments(
        connectionId,
        database,
        collection,
        {
          filter:
            scope.kind === "collection"
              ? null
              : scope.kind === "filter"
                ? scope.filter
                : JSON.stringify({ _id: scope.id }),
          targetConnectionId: target.connectionId,
          targetDatabase: target.database,
          targetCollection: target.collection,
          onConflict,
          copyIndexes,
        },
        operationId.current,
        (progress) => setPhase((current) => (current.kind === "running" ? { ...current, progress } : current)),
      );

      setPhase({ kind: "done", summary, target });
      if (summary.created) void workspace?.refreshTree(target.connectionId, target.database);
      if (!summary.cancelled) announceChange(target, operationId.current);
    } catch (cause) {
      setPhase({ kind: "choosing" });
      setError(errorMessage(cause, "The copy failed"));
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canCopy) return;

    const approved =
      !production ||
      (await confirm({
        title: "Copy into production?",
        description: `The documents go into ${databaseName}.${collectionName} on ${connectionName(workspace, targetConnection)}, a production connection.`,
        confirmLabel: "Copy into production",
      }));

    if (approved) void run();
  };

  const handleCancel = () => {
    setPhase((current) => (current.kind === "running" ? { ...current, cancelling: true } : current));
    void mongoApiService.cancelOperation(operationId.current).catch(() => {
      // If the request can't be delivered the copy simply runs to the end.
    });
  };

  const running = phase.kind === "running";
  const what =
    scope.kind === "collection"
      ? `Every document of ${database}.${collection}`
      : scope.kind === "filter"
        ? scope.count === null
          ? `The documents of ${database}.${collection} matching the filter`
          : `The ${plural(scope.count, "document")} of ${database}.${collection} matching the filter`
        : `One document of ${database}.${collection}`;

  return (
    <Dialog
      open
      // Closing would hide a copy that keeps running: it has to be cancelled first.
      onClose={() => !running && onClose()}
      title={scope.kind === "document" ? "Copy the document" : "Copy documents"}
      description="Into a collection of this or another connection."
    >
      {phase.kind === "choosing" && (
        <form onSubmit={handleSubmit} className="space-y-3 px-5 py-4 text-xs">
          <p>
            {what}
            {scope.kind === "document" && (
              <span className="ml-1.5 font-mono text-muted">
                <ChipValue value={scope.id} />
              </span>
            )}
            .
          </p>

          <div className="space-y-1">
            <Label htmlFor="copy-connection">To the connection</Label>
            <select
              id="copy-connection"
              value={targetConnection}
              onChange={(event) => chooseConnection(event.target.value)}
              className={SELECT}
            >
              {connections.map((connection) => (
                <option key={connection.id} value={connection.id}>
                  {connection.name}
                  {connection.id === connectionId ? " (this one)" : ""}
                  {connection.environment === "production" ? " · production" : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="copy-database">Database</Label>
              <Input
                id="copy-database"
                list="copy-databases"
                value={targetDatabase}
                onChange={(event) => setTargetDatabase(event.target.value)}
                className="h-8 font-mono text-xs"
              />
              <datalist id="copy-databases">
                {databases.status === "ready" && databases.items.map((name) => <option key={name} value={name} />)}
              </datalist>
            </div>
            <div className="space-y-1">
              <Label htmlFor="copy-collection">Collection</Label>
              <Input
                id="copy-collection"
                list="copy-collections"
                value={targetCollection}
                onChange={(event) => setTargetCollection(event.target.value)}
                className="h-8 font-mono text-xs"
              />
              <datalist id="copy-collections">
                {collections.status === "ready" &&
                  collections.items
                    .filter((item) => item.type !== "View")
                    .map((item) => <option key={item.name} value={item.name} />)}
              </datalist>
            </div>
          </div>

          <p className="text-muted" role="status">
            {!ready ? (
              <span className="flex items-center gap-1.5">
                <LoaderCircle className="size-3.5 animate-spin" />
                {databases.status === "loading" ? "Connecting…" : "Looking at the target…"}
              </span>
            ) : isSource ? (
              "That is the collection the documents come from. Choose another one."
            ) : isView ? (
              <span className="text-danger">{collectionName} is a view, which can't hold documents.</span>
            ) : !databaseName || !collectionName ? (
              "Enter the database and the collection to copy into."
            ) : existing ? (
              "This collection exists: the documents are added to what it holds."
            ) : (
              `A new ${databaseExists ? "collection" : "database and collection"}, created with the options of ${collection}.`
            )}
          </p>

          {existing && !isView && !isSource && (
            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 text-muted">When a document with the same _id is already there</legend>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="radio"
                  name="copy-conflict"
                  checked={onConflict === "skip"}
                  onChange={() => setOnConflict("skip")}
                  className="accent-[var(--accent)]"
                />
                Keep it, and leave the copied one out
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="radio"
                  name="copy-conflict"
                  checked={onConflict === "replace"}
                  onChange={() => setOnConflict("replace")}
                  className="accent-[var(--accent)]"
                />
                Replace it with the copied one
              </label>
            </fieldset>
          )}

          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={copyIndexes}
              onChange={(event) => setCopyIndexes(event.target.checked)}
              className="accent-[var(--accent)]"
            />
            Copy the indexes of {collection} too
          </label>

          {databases.status === "error" && <p className="break-words text-danger">{databases.message}</p>}
          {collections.status === "error" && <p className="break-words text-danger">{collections.message}</p>}
          {error && <p className="break-words text-danger">{error}</p>}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!canCopy}>
              Copy
            </Button>
          </div>
        </form>
      )}

      {phase.kind === "running" && (
        <>
          <div className="space-y-3 px-5 py-6" role="status">
            <div className="flex items-center gap-2">
              <LoaderCircle className="size-4 shrink-0 animate-spin text-muted" />
              <span className="truncate">
                {phase.cancelling
                  ? "Cancelling…"
                  : phase.progress
                    ? `Copied ${phase.progress.done.toLocaleString(LOCALE)} of ${plural(phase.progress.total, "document")}`
                    : "Starting…"}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-hover">
              <div
                className="h-full rounded-full bg-accent transition-[width]"
                style={{
                  width: phase.progress?.total ? `${(phase.progress.done / phase.progress.total) * 100}%` : "0%",
                }}
              />
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            <Button disabled={phase.cancelling} onClick={handleCancel}>
              Cancel copy
            </Button>
          </div>
        </>
      )}

      {phase.kind === "done" && (
        <>
          <div className="space-y-2 px-5 py-6 text-xs" role="status">
            {phase.summary.cancelled ? (
              <p>
                Copy cancelled.{" "}
                {phase.summary.created
                  ? "The collection it had created was removed."
                  : "The documents copied until then stay in the target collection."}
              </p>
            ) : (
              <>
                <p className="flex items-center gap-2 text-sm">
                  <CircleCheck className="size-4 shrink-0 text-accent" />
                  Copied into
                  <span className="truncate font-mono text-xs">
                    {connectionName(workspace, phase.target.connectionId)} · {phase.target.database}.
                    {phase.target.collection}
                  </span>
                </p>
                <ul className="space-y-0.5 text-muted">
                  <li>{plural(phase.summary.inserted, "document")} added</li>
                  {phase.summary.replaced > 0 && <li>{plural(phase.summary.replaced, "document")} replaced</li>}
                  {phase.summary.skipped > 0 && (
                    <li>
                      {plural(phase.summary.skipped, "document")} left out, as one with the same key was already there
                    </li>
                  )}
                  {phase.summary.created && <li>The collection was created with the options of {collection}</li>}
                  {phase.summary.indexes > 0 && <li>{plural(phase.summary.indexes, "index", "indexes")} copied</li>}
                </ul>
                {phase.summary.failed > 0 && (
                  <p className="break-words text-danger">
                    {plural(phase.summary.failed, "document")} refused by the target
                    {phase.summary.firstFailure ? `: ${phase.summary.firstFailure}` : "."}
                  </p>
                )}
                {phase.summary.indexFailure && (
                  <p className="break-words text-danger">The indexes weren't copied: {phase.summary.indexFailure}</p>
                )}
              </>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            {!phase.summary.cancelled && workspace && (
              <Button
                variant="ghost"
                onClick={() => {
                  workspace.openCollection(phase.target.connectionId, phase.target.database, phase.target.collection);
                  onClose();
                }}
              >
                Open {phase.target.collection}
              </Button>
            )}
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
        </>
      )}
      {confirmDialog}
    </Dialog>
  );
}
