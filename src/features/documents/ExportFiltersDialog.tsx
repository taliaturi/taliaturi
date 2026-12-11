import { save } from "@tauri-apps/plugin-dialog";
import { CircleCheck, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { connectionName, useWorkspace } from "../../app/workspace";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService } from "../../services/mongoApiService";
import { buildFilterFile, exportFileName, type SharedFilter } from "./filterFile";
import { parseAllSavedFilters } from "./savedFilters";

interface ExportFiltersDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  onClose: () => void;
}

type Scope = "collection" | "connection";

type Loaded = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; all: SharedFilter[] };

const count = (filters: number) => `${filters.toLocaleString(LOCALE)} saved ${filters === 1 ? "filter" : "filters"}`;

// Writes saved filters to a file for others to import, without anything about the connection.
export function ExportFiltersDialog({ connectionId, database, collection, onClose }: ExportFiltersDialogProps) {
  const workspace = useWorkspace();
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [scope, setScope] = useState<Scope>("collection");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [written, setWritten] = useState<{ path: string; filters: number } | null>(null);

  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .listCollectionFilters()
      .then((value) => {
        if (cancelled) return;

        const all = parseAllSavedFilters(value)
          .filter((location) => location.connectionId === connectionId)
          .map(({ database, collection, filter }) => ({
            database,
            collection,
            name: filter.name,
            state: filter.state,
          }));
        setLoaded({ status: "ready", all });
      })
      .catch(
        (cause) =>
          !cancelled && setLoaded({ status: "error", message: errorMessage(cause, "Failed to read saved filters") }),
      );

    return () => {
      cancelled = true;
    };
  }, [connectionId]);

  const all = loaded.status === "ready" ? loaded.all : [];
  const here = all.filter((filter) => filter.database === database && filter.collection === collection);
  const collections = new Set(all.map((filter) => `${filter.database}.${filter.collection}`)).size;
  const chosen = scope === "collection" ? here : all;
  const name = connectionName(workspace, connectionId);

  const handleExport = async () => {
    setError(null);
    let path: string | null;

    try {
      path = await save({
        title: "Export saved filters",
        defaultPath: exportFileName(scope === "collection" ? `${database}.${collection}` : name),
        filters: [{ name: "Saved filters", extensions: ["json"] }],
      });
    } catch (cause) {
      setError(errorMessage(cause, "Failed to open the save dialog"));
      return;
    }

    if (!path) return;
    setSaving(true);

    try {
      await mongoApiService.writeFiltersFile(path, buildFilterFile(chosen));
      setWritten({ path, filters: chosen.length });
    } catch (cause) {
      setError(errorMessage(cause, "Failed to export the saved filters"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Export saved filters"
      description="A file to share with your team. It holds each filter with its database and collection, and nothing about your connection."
    >
      {written ? (
        <>
          <div className="space-y-2 px-5 py-4 text-xs">
            <p className="flex items-center gap-1.5" role="status">
              <CircleCheck className="size-4 text-accent" />
              Exported {count(written.filters)}.
            </p>
            <p className="font-mono break-all text-muted">{written.path}</p>
            <p className="text-muted">Others import it from the Saved menu of a collection.</p>
          </div>
          <div className="flex justify-end border-t px-5 py-3">
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
        </>
      ) : (
        <div className="space-y-4 px-5 py-4 text-xs">
          {loaded.status === "loading" && (
            <p className="flex items-center gap-1.5 text-muted">
              <LoaderCircle className="size-3.5 animate-spin" />
              Reading saved filters…
            </p>
          )}
          {loaded.status === "error" && <p className="break-words text-danger">{loaded.message}</p>}

          {loaded.status === "ready" && (
            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 text-muted">Which filters</legend>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="radio"
                  name="export-filters-scope"
                  checked={scope === "collection"}
                  onChange={() => setScope("collection")}
                  className="accent-[var(--accent)]"
                />
                Those of {database}.{collection}
                <span className="text-subtle">{count(here.length)}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="radio"
                  name="export-filters-scope"
                  checked={scope === "connection"}
                  onChange={() => setScope("connection")}
                  className="accent-[var(--accent)]"
                />
                Those of every collection of {name}
                <span className="text-subtle">
                  {count(all.length)} in {collections} {collections === 1 ? "collection" : "collections"}
                </span>
              </label>
            </fieldset>
          )}

          {loaded.status === "ready" && chosen.length === 0 && (
            <p className="text-muted">There are no saved filters to export. Save one from the Saved menu first.</p>
          )}
          {error && <p className="break-words text-danger">{error}</p>}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" disabled={chosen.length === 0 || saving} onClick={() => void handleExport()}>
              {saving && <LoaderCircle className="size-3.5 animate-spin" />}
              Export…
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
