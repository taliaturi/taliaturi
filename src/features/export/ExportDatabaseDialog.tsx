import { save } from "@tauri-apps/plugin-dialog";
import { CircleCheck, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type ExportProgress, type ExportSummary } from "../../services/mongoApiService";
import { useUnsavedWork } from "../../app/unsaved";
import { useJob } from "../activity/jobs";
import { ShowInFolder } from "./ShowInFolder";

const checkboxClass = "size-3.5 accent-[var(--accent)]";

type Phase =
  | { kind: "choosing" }
  | { kind: "running"; path: string; progress: ExportProgress | null; cancelling: boolean }
  | { kind: "done"; path: string; summary: ExportSummary };

interface ExportDatabaseDialogProps {
  connectionId: string;
  database: string;
  onClose: () => void;
}

const today = () => new Date().toISOString().slice(0, 10);

export function ExportDatabaseDialog({ connectionId, database, onClose }: ExportDatabaseDialogProps) {
  // Collections that can be exported, null while they are being listed.
  const [collections, setCollections] = useState<string[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pretty, setPretty] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "choosing" });
  useUnsavedWork(phase.kind === "running" ? "a database export in progress" : null);
  useJob(
    phase.kind === "running"
      ? {
          title: `Export of ${database}`,
          detail: phase.progress
            ? `Collection ${phase.progress.collectionIndex + 1} of ${phase.progress.collectionCount}: ${phase.progress.collection}`
            : "Starting…",
          share: phase.progress ? phase.progress.collectionIndex / phase.progress.collectionCount : null,
        }
      : null,
  );
  const [error, setError] = useState<string | null>(null);
  const exportId = useRef(crypto.randomUUID());

  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .getCollections(connectionId, database)
      .then((all) => {
        if (cancelled) return;

        // A view has no data of its own: exporting it would only copy what its source already holds.
        const names = all
          .filter((collection) => collection.type !== "View")
          .map((collection) => collection.name)
          .sort((a, b) => a.localeCompare(b));

        setCollections(names);
        // The server's own collections, such as the profiler's system.profile, are left out unless chosen,
        // as scheduled backups and clones leave them out.
        setSelected(new Set(names.filter((name) => !name.startsWith("system."))));
      })
      .catch((cause) => {
        if (!cancelled) {
          setCollections([]);
          setError(errorMessage(cause, "Failed to list the collections"));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId, database]);

  const toggle = (name: string) => {
    const next = new Set(selected);

    if (!next.delete(name)) next.add(name);
    setSelected(next);
  };

  const handleExport = async () => {
    setError(null);

    let path: string | null;

    try {
      path = await save({
        title: `Export ${database}`,
        defaultPath: `${database}-${today()}.zip`,
        filters: [{ name: "ZIP archive", extensions: ["zip"] }],
      });
    } catch (cause) {
      setError(errorMessage(cause, "Failed to open the save dialog"));
      return;
    }

    // The save dialog was dismissed.
    if (!path) return;

    setPhase({ kind: "running", path, progress: null, cancelling: false });

    try {
      const summary = await mongoApiService.exportDatabase(
        connectionId,
        database,
        // In the order shown, not the order they were ticked.
        { collections: (collections ?? []).filter((name) => selected.has(name)), path, pretty, exportId: exportId.current },
        (progress) => setPhase((current) => (current.kind === "running" ? { ...current, progress } : current)),
      );

      setPhase({ kind: "done", path, summary });
    } catch (cause) {
      setPhase({ kind: "choosing" });
      setError(errorMessage(cause, "The export failed"));
    }
  };

  const handleCancel = () => {
    setPhase((current) => (current.kind === "running" ? { ...current, cancelling: true } : current));
    void mongoApiService.cancelOperation(exportId.current).catch(() => {
      // If the request can't be delivered the export simply runs to the end.
    });
  };

  const running = phase.kind === "running";

  return (
    <Dialog
      open
      // Closing would hide an export that keeps running: it has to be cancelled first.
      onClose={() => !running && onClose()}
      title={`Export ${database}`}
      description="Creates a ZIP archive with one JSON file per collection, keeping every value's type."
    >
      {phase.kind === "choosing" && (
        <>
          <div className="space-y-3 px-5 py-4">
            <div className="flex items-baseline justify-between">
              <span className="text-xs font-medium text-muted">
                Collections{collections && ` (${selected.size} of ${collections.length})`}
              </span>
              {collections && collections.length > 0 && (
                <button
                  type="button"
                  className="text-xs text-muted hover:text-fg"
                  onClick={() => setSelected(selected.size === collections.length ? new Set() : new Set(collections))}
                >
                  {selected.size === collections.length ? "Select none" : "Select all"}
                </button>
              )}
            </div>

            <div className="max-h-56 overflow-y-auto rounded-md border py-1">
              {collections === null ? (
                <p className="px-3 py-2 text-xs text-muted">Loading collections…</p>
              ) : collections.length === 0 ? (
                <p className="px-3 py-2 text-xs text-muted">This database has no collections to export.</p>
              ) : (
                collections.map((name) => (
                  <label key={name} className="flex cursor-pointer items-center gap-2 px-3 py-1 hover:bg-hover">
                    <input
                      type="checkbox"
                      className={checkboxClass}
                      checked={selected.has(name)}
                      onChange={() => toggle(name)}
                    />
                    <span className="truncate font-mono text-xs">{name}</span>
                  </label>
                ))
              )}
            </div>

            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className={checkboxClass}
                checked={pretty}
                onChange={(event) => setPretty(event.target.checked)}
              />
              Indent the JSON
              <span className="text-xs text-subtle">easier to read, larger files</span>
            </label>

            <p className="min-h-5 text-xs break-words text-danger" role="status">
              {error}
            </p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" disabled={selected.size === 0} onClick={() => void handleExport()}>
              Export…
            </Button>
          </div>
        </>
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
                    ? `Collection ${phase.progress.collectionIndex + 1} of ${phase.progress.collectionCount}: ${phase.progress.collection}`
                    : "Starting…"}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-hover">
              <div
                className="h-full rounded-full bg-accent transition-[width]"
                style={{
                  width: phase.progress
                    ? `${(phase.progress.collectionIndex / phase.progress.collectionCount) * 100}%`
                    : "0%",
                }}
              />
            </div>
            <p className="text-xs text-muted">{(phase.progress?.documents ?? 0).toLocaleString(LOCALE)} documents written</p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            <Button disabled={phase.cancelling} onClick={handleCancel}>
              Cancel export
            </Button>
          </div>
        </>
      )}

      {phase.kind === "done" && (
        <>
          <div className="space-y-2 px-5 py-6" role="status">
            {phase.summary.cancelled ? (
              <p>Export cancelled. No file was written.</p>
            ) : (
              <>
                <p className="flex items-center gap-2">
                  <CircleCheck className="size-4 shrink-0 text-accent" />
                  Exported {phase.summary.documents.toLocaleString(LOCALE)} documents from {phase.summary.collections}{" "}
                  {phase.summary.collections === 1 ? "collection" : "collections"}.
                </p>
                <p className="font-mono text-xs break-all text-muted">{phase.path}</p>
              </>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            {!phase.summary.cancelled && <ShowInFolder path={phase.path} />}
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
