import { LoaderCircle } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Label } from "../../components/ui/field";
import { errorMessage } from "../../lib/format";
import { mongoApiService } from "../../services/mongoApiService";
import { ChipValue } from "../documents/FilterBar";
import { useWorkspace } from "../../app/workspace";
import type { CompareSide } from "./compareContext";

type Names = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; names: string[] };

const SELECT = "h-8 w-full rounded-md border bg-app px-2 text-xs text-fg disabled:opacity-50";

interface ComparePlaceDialogProps {
  // The document to look for elsewhere, by its _id.
  side: CompareSide;
  onCompare: (other: CompareSide) => void;
  onClose: () => void;
}

// Chooses where to look for the same document: another connection, database or collection.
export function ComparePlaceDialog({ side, onCompare, onClose }: ComparePlaceDialogProps) {
  const workspace = useWorkspace();
  const connections = workspace?.connections ?? [];
  const ensureConnected = workspace?.ensureConnected;
  // Another connection is the usual case, e.g. production against test.
  const [connectionId, setConnectionId] = useState(
    () => connections.find((connection) => connection.id !== side.connectionId)?.id ?? side.connectionId,
  );
  const [database, setDatabase] = useState(side.database);
  const [collection, setCollection] = useState(side.collection);
  const [databases, setDatabases] = useState<Names>({ status: "loading" });
  const [collections, setCollections] = useState<Names>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    setDatabases({ status: "loading" });

    (async () => {
      try {
        if (ensureConnected && !(await ensureConnected(connectionId))) {
          throw new Error("Could not connect. The connection shows why in the sidebar.");
        }
        const names = (await mongoApiService.getDatabases(connectionId)).map((info) => info.name);
        if (cancelled) return;
        setDatabases({ status: "ready", names });
        // Keep the same database when it exists there too.
        setDatabase((current) =>
          names.includes(current) ? current : names.includes(side.database) ? side.database : (names[0] ?? ""),
        );
      } catch (cause) {
        if (!cancelled) setDatabases({ status: "error", message: errorMessage(cause, "Failed to list the databases") });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [connectionId, ensureConnected, side.database]);

  const databaseReady = databases.status === "ready" && databases.names.includes(database);

  useEffect(() => {
    if (!databaseReady) return;
    let cancelled = false;
    setCollections({ status: "loading" });

    mongoApiService
      .getCollections(connectionId, database)
      .then((infos) => {
        if (cancelled) return;
        const names = infos.map((info) => info.name).sort((a, b) => a.localeCompare(b));
        setCollections({ status: "ready", names });
        setCollection((current) =>
          names.includes(current) ? current : names.includes(side.collection) ? side.collection : (names[0] ?? ""),
        );
      })
      .catch(
        (cause) =>
          !cancelled &&
          setCollections({ status: "error", message: errorMessage(cause, "Failed to list the collections") }),
      );

    return () => {
      cancelled = true;
    };
  }, [connectionId, database, databaseReady, side.collection]);

  const isSame = connectionId === side.connectionId && database === side.database && collection === side.collection;
  const canCompare =
    databaseReady && collections.status === "ready" && collections.names.includes(collection) && !isSame;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canCompare) return;
    onCompare({ connectionId, database, collection, id: side.id });
  };

  const error =
    databases.status === "error" ? databases.message : collections.status === "error" ? collections.message : null;
  const loading = databases.status === "loading" || (databaseReady && collections.status === "loading");

  return (
    <Dialog
      open
      onClose={onClose}
      title="Compare with the same document elsewhere"
      description="The document with the same _id, on another connection, database or collection."
    >
      <form onSubmit={handleSubmit} className="space-y-3 px-5 py-4 text-xs">
        <p className="truncate font-mono">
          <span className="font-sans text-muted">_id </span>
          <ChipValue value={side.id} />
        </p>

        <div className="space-y-1">
          <Label htmlFor="compare-connection">Connection</Label>
          <select
            id="compare-connection"
            value={connectionId}
            onChange={(event) => setConnectionId(event.target.value)}
            className={SELECT}
          >
            {connections.map((connection) => (
              <option key={connection.id} value={connection.id}>
                {connection.name}
                {connection.id === side.connectionId ? " (this one)" : ""}
              </option>
            ))}
          </select>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <Label htmlFor="compare-database">Database</Label>
            <select
              id="compare-database"
              value={database}
              disabled={databases.status !== "ready"}
              onChange={(event) => setDatabase(event.target.value)}
              className={SELECT}
            >
              {databases.status === "ready" ? (
                databases.names.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))
              ) : (
                <option value={database}>{database}</option>
              )}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="compare-collection">Collection</Label>
            <select
              id="compare-collection"
              value={collection}
              disabled={collections.status !== "ready" || !databaseReady}
              onChange={(event) => setCollection(event.target.value)}
              className={SELECT}
            >
              {collections.status === "ready" && databaseReady ? (
                collections.names.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))
              ) : (
                <option value={collection}>{collection}</option>
              )}
            </select>
          </div>
        </div>

        {loading && (
          <p className="flex items-center gap-1.5 text-muted">
            <LoaderCircle className="size-3.5 animate-spin" />
            {databases.status === "loading" ? "Connecting…" : "Listing the collections…"}
          </p>
        )}
        {error && <p className="break-words text-danger">{error}</p>}
        {isSame && !loading && <p className="text-muted">That is where this document is. Choose another place.</p>}

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!canCompare}>
            Compare
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
