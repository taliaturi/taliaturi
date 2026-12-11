import { open } from "@tauri-apps/plugin-dialog";
import { CircleCheck, FolderOpen, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { errorMessage, LOCALE } from "../../lib/format";
import {
  mongoApiService,
  type ArchiveInfo,
  type ImportProgress,
  type ImportSummary,
} from "../../services/mongoApiService";
import { databaseNameSyntaxProblem } from "../clone/databaseName";
import { useUnsavedWork } from "../../app/unsaved";
import { useJob } from "../activity/jobs";

const checkboxClass = "size-3.5 accent-[var(--accent)]";

type Phase =
  | { kind: "choosing" }
  | { kind: "running"; progress: ImportProgress | null; cancelling: boolean }
  | { kind: "done"; target: string; summary: ImportSummary };

interface ImportDatabaseDialogProps {
  connectionId: string;
  // Names of the databases of the connection, to tell an import into an existing one from a new one.
  existing: string[];
  onClose: () => void;
  // Called when an import changed something, so the databases can be listed again.
  onImported: () => void;
  // An archive to start with, e.g. a backup chosen to be restored.
  initialPath?: string;
  // The database to import into, when the import was started from one; otherwise the archive's own.
  initialTarget?: string;
}

const plural = (count: number, noun: string, many = `${noun}s`) =>
  `${count.toLocaleString(LOCALE)} ${count === 1 ? noun : many}`;

// "C:\exports\shop-2026-10-11.zip" -> "shop-2026-10-11"
const fileStem = (path: string) => (path.split(/[\\/]/).pop() ?? "").replace(/\.zip$/i, "");

export function ImportDatabaseDialog({
  connectionId,
  existing,
  onClose,
  onImported,
  initialPath,
  initialTarget,
}: ImportDatabaseDialogProps) {
  const [path, setPath] = useState<string | null>(null);
  const [archive, setArchive] = useState<ArchiveInfo | null>(null);
  const [target, setTarget] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [views, setViews] = useState<Set<string>>(new Set());
  // Collections the target database already has, when it exists.
  const [present, setPresent] = useState<Set<string>>(new Set());
  const [phase, setPhase] = useState<Phase>({ kind: "choosing" });
  useUnsavedWork(phase.kind === "running" ? "a database import in progress" : null);
  useJob(
    phase.kind === "running"
      ? {
          title: `Import into ${target.trim() || "a database"}`,
          detail: phase.progress
            ? `Collection ${phase.progress.collectionIndex + 1} of ${phase.progress.collectionCount}: ${phase.progress.collection}`
            : "Starting…",
          share: phase.progress ? phase.progress.collectionIndex / phase.progress.collectionCount : null,
        }
      : null,
  );
  const [error, setError] = useState<string | null>(null);
  const operationId = useRef(crypto.randomUUID());

  const targetName = target.trim();
  const targetExists = existing.includes(targetName);

  // Knowing what is already there lets the dialog say which collections would be skipped or replaced.
  useEffect(() => {
    setPresent(new Set());

    if (!targetExists) return;

    let cancelled = false;

    mongoApiService
      .getCollections(connectionId, targetName)
      .then((collections) => {
        if (!cancelled) setPresent(new Set(collections.map((collection) => collection.name)));
      })
      .catch(() => {
        // Without the list the import still works; the summary reports what was skipped.
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId, targetName, targetExists]);

  const handleChooseFile = async () => {
    setError(null);

    try {
      const chosen = await open({
        title: "Import database",
        multiple: false,
        directory: false,
        filters: [{ name: "ZIP archive", extensions: ["zip"] }],
      });

      // The dialog was dismissed.
      if (!chosen) return;

      await loadArchive(chosen);
    } catch (cause) {
      setError(errorMessage(cause, "Failed to read the archive"));
    }
  };

  const loadArchive = async (chosen: string) => {
    const info = await mongoApiService.inspectArchive(chosen);

    setPath(chosen);
    setArchive(info);
    setSelected(new Set(info.collections.map((collection) => collection.collection)));
    setViews(new Set(info.views.map((view) => view.name)));
    setTarget(initialTarget ?? info.database ?? fileStem(chosen));
  };

  useEffect(() => {
    if (!initialPath) return;

    loadArchive(initialPath).catch((cause) => setError(errorMessage(cause, "Failed to read the archive")));
    // Only the archive the dialog opened with.
  }, []);

  const toggle = (name: string) => {
    const next = new Set(selected);

    if (!next.delete(name)) next.add(name);
    setSelected(next);
  };

  const names = archive?.collections.map((collection) => collection.collection) ?? [];
  const chosen = names.filter((name) => selected.has(name));
  const clashing = chosen.filter((name) => present.has(name));
  // Names that differ only by case can't coexist on a deployment.
  const sameButForCase = existing.find(
    (name) => name !== targetName && name.toLowerCase() === targetName.toLowerCase(),
  );
  const nameProblem = !archive
    ? null
    : (databaseNameSyntaxProblem(target) ??
      (sameButForCase ? `A database named "${sameButForCase}" exists: use exactly that name to import into it` : null));
  const ready = path !== null && chosen.length > 0 && nameProblem === null;
  const running = phase.kind === "running";

  const handleImport = async () => {
    if (!path || !ready) return;

    setError(null);
    setPhase({ kind: "running", progress: null, cancelling: false });

    try {
      const summary = await mongoApiService.importDatabase(
        connectionId,
        {
          path,
          targetName,
          collections: chosen,
          replaceExisting,
          views: [...views],
          operationId: operationId.current,
        },
        (progress) => setPhase((current) => (current.kind === "running" ? { ...current, progress } : current)),
      );

      setPhase({ kind: "done", target: targetName, summary });
      if (summary.collections > 0) onImported();
    } catch (cause) {
      setPhase({ kind: "choosing" });
      setError(errorMessage(cause, "The import failed"));
      // Collections imported before the failure are kept, so the list may have changed.
      onImported();
    }
  };

  const handleCancel = () => {
    setPhase((current) => (current.kind === "running" ? { ...current, cancelling: true } : current));
    void mongoApiService.cancelOperation(operationId.current).catch(() => {
      // If the request can't be delivered the import simply runs to the end.
    });
  };

  return (
    <Dialog
      open
      // Closing would hide an import that keeps running: it has to be cancelled first.
      onClose={() => !running && onClose()}
      title={initialTarget ? `Import into ${initialTarget}` : "Import database"}
      description="Loads collections from a ZIP archive created by Export database."
    >
      {phase.kind === "choosing" && (
        <>
          <div className="max-h-[65vh] space-y-3 overflow-y-auto px-5 py-4">
            <div className="flex items-center gap-2">
              <Button onClick={() => void handleChooseFile()}>
                <FolderOpen className="size-3.5" />
                {path ? "Choose another file…" : "Choose file…"}
              </Button>
              {path && (
                <span className="min-w-0 truncate font-mono text-xs text-muted" title={path}>
                  {path}
                </span>
              )}
            </div>

            {archive && (
              <>
                <div>
                  <Label htmlFor="import-target">Import into database</Label>
                  <Input
                    id="import-target"
                    value={target}
                    onChange={(event) => setTarget(event.target.value)}
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                  <p className="mt-1.5 text-xs text-subtle">
                    {nameProblem
                      ? null
                      : targetExists
                        ? "This database exists: the collections are added to it."
                        : "This database will be created."}
                  </p>
                </div>

                <div>
                  <div className="flex items-baseline justify-between">
                    <span className="mb-1.5 text-xs font-medium text-muted">
                      Collections ({chosen.length} of {names.length})
                    </span>
                    {names.length > 0 && (
                      <button
                        type="button"
                        className="text-xs text-muted hover:text-fg"
                        onClick={() => setSelected(chosen.length === names.length ? new Set() : new Set(names))}
                      >
                        {chosen.length === names.length ? "Select none" : "Select all"}
                      </button>
                    )}
                  </div>
                  <div className="max-h-48 overflow-y-auto rounded-md border py-1">
                    {archive.collections.length === 0 && (
                      <p className="px-3 py-2 text-xs text-muted">This archive has no collections to import.</p>
                    )}
                    {archive.collections.map(({ collection, documents, indexes }) => (
                      <label key={collection} className="flex cursor-pointer items-center gap-2 px-3 py-1 hover:bg-hover">
                        <input
                          type="checkbox"
                          className={checkboxClass}
                          checked={selected.has(collection)}
                          onChange={() => toggle(collection)}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-xs">{collection}</span>
                        {present.has(collection) && (
                          <span className="shrink-0 rounded border px-1.5 py-px text-xs text-muted">exists</span>
                        )}
                        {indexes > 0 && (
                          <span className="shrink-0 text-xs text-subtle">{plural(indexes, "index", "indexes")}</span>
                        )}
                        {documents !== null && (
                          <span className="shrink-0 text-xs text-subtle">{plural(documents, "document")}</span>
                        )}
                      </label>
                    ))}
                  </div>
                  <p className="mt-1.5 text-xs text-subtle">
                    Each collection is created with the options it was exported with, and its indexes are built
                    once its documents are in.
                  </p>
                </div>

                {archive.views.length > 0 && (
                  <div>
                    <span className="mb-1.5 block text-xs font-medium text-muted">Views</span>
                    <div className="max-h-32 overflow-y-auto rounded-md border py-1">
                      {archive.views.map((view) => (
                        <label key={view.name} className="flex cursor-pointer items-center gap-2 px-3 py-1 hover:bg-hover">
                          <input
                            type="checkbox"
                            className={checkboxClass}
                            checked={views.has(view.name)}
                            onChange={() => {
                              const next = new Set(views);
                              if (!next.delete(view.name)) next.add(view.name);
                              setViews(next);
                            }}
                          />
                          <span className="min-w-0 flex-1 truncate font-mono text-xs">{view.name}</span>
                          <span className="shrink-0 text-xs text-subtle">on {view.viewOn}</span>
                        </label>
                      ))}
                    </div>
                    <p className="mt-1.5 text-xs text-subtle">
                      Created after the collections, where the database has nothing by that name.
                    </p>
                  </div>
                )}

                {targetExists && (
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        className={checkboxClass}
                        checked={replaceExisting}
                        onChange={(event) => setReplaceExisting(event.target.checked)}
                      />
                      Replace collections that already exist
                    </label>
                    {clashing.length > 0 && (
                      <p className={replaceExisting ? "text-xs text-danger" : "text-xs text-subtle"}>
                        {replaceExisting
                          ? `${plural(clashing.length, "collection")} of ${targetName} will be deleted and loaded again from the archive: ${clashing.join(", ")}.`
                          : `${plural(clashing.length, "collection")} already in ${targetName} will be left as ${clashing.length === 1 ? "it is" : "they are"} and not imported.`}
                      </p>
                    )}
                  </div>
                )}
              </>
            )}

            <p className="min-h-5 text-xs break-words text-danger" role="status">
              {error ?? nameProblem}
            </p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!ready} onClick={() => void handleImport()}>
              Import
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
            <p className="text-xs text-muted">{plural(phase.progress?.documents ?? 0, "document")} imported</p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            <Button disabled={phase.cancelling} onClick={handleCancel}>
              Cancel import
            </Button>
          </div>
        </>
      )}

      {phase.kind === "done" && (
        <>
          <div className="space-y-2 px-5 py-6" role="status">
            <p className="flex items-center gap-2">
              {!phase.summary.cancelled && <CircleCheck className="size-4 shrink-0 text-accent" />}
              {phase.summary.cancelled ? "Import cancelled." : "Import finished."}
            </p>
            <p className="text-xs text-muted">
              {plural(phase.summary.collections, "collection")} and {plural(phase.summary.documents, "document")} imported
              into <span className="font-mono">{phase.target}</span>.
              {phase.summary.cancelled && " The collection being imported when you cancelled was removed."}
            </p>
            {(phase.summary.indexes > 0 || phase.summary.views.length > 0) && (
              <p className="text-xs text-muted">
                {plural(phase.summary.indexes, "index", "indexes")} built
                {phase.summary.views.length > 0 && (
                  <>
                    , and the {phase.summary.views.length === 1 ? "view" : "views"}{" "}
                    <span className="font-mono">{phase.summary.views.join(", ")}</span> created
                  </>
                )}
                .
              </p>
            )}
            {[...phase.summary.indexFailures, ...phase.summary.viewFailures].length > 0 && (
              <ul className="space-y-0.5 text-xs break-words text-danger">
                {[...phase.summary.indexFailures, ...phase.summary.viewFailures].map((failure) => (
                  <li key={failure}>{failure}</li>
                ))}
              </ul>
            )}
            {phase.summary.skipped.length > 0 && (
              <p className="text-xs break-words text-muted">
                Already there and left untouched: <span className="font-mono">{phase.summary.skipped.join(", ")}</span>.
              </p>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
