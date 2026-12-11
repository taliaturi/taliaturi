import { save } from "@tauri-apps/plugin-dialog";
import { CircleCheck, LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type DocumentExportFormat } from "../../services/mongoApiService";
import { useUnsavedWork } from "../../app/unsaved";
import { useJob } from "../activity/jobs";
import { ShowInFolder } from "./ShowInFolder";

const FORMATS: { id: DocumentExportFormat; label: string; hint: string; extension: string; filter: string }[] = [
  {
    id: "csv",
    label: "CSV",
    hint: "A table for spreadsheets: one column per field, nested fields included",
    extension: "csv",
    filter: "CSV file",
  },
  {
    id: "jsonl",
    label: "JSON, one document per line",
    hint: "Keeps every value's type; can be imported back or read by mongoimport",
    extension: "json",
    filter: "JSON file",
  },
  {
    id: "json",
    label: "JSON, indented",
    hint: "Keeps every value's type; easier to read, larger file",
    extension: "json",
    filter: "JSON file",
  },
];

type Phase =
  | { kind: "choosing" }
  | { kind: "running"; documents: number; cancelling: boolean }
  | { kind: "done"; path: string; documents: number; cancelled: boolean };

interface ExportDocumentsDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  // The query to export, as Extended JSON text; empty for no filter or no sort.
  filter: string;
  sort: string;
  // What the query selects, in words, or null when it selects everything.
  description: string | null;
  // How many documents match, when known.
  total: number | null;
  onClose: () => void;
}

export function ExportDocumentsDialog({
  connectionId,
  database,
  collection,
  filter,
  sort,
  description,
  total,
  onClose,
}: ExportDocumentsDialogProps) {
  const [format, setFormat] = useState<DocumentExportFormat>("csv");
  const [phase, setPhase] = useState<Phase>({ kind: "choosing" });
  useUnsavedWork(phase.kind === "running" ? "an export in progress" : null);
  useJob(
    phase.kind === "running"
      ? {
          title: `Export of ${collection}`,
          detail: `${phase.documents.toLocaleString(LOCALE)} documents written`,
          share: total ? Math.min(phase.documents / total, 1) : null,
        }
      : null,
  );
  const [error, setError] = useState<string | null>(null);
  const operationId = useRef(crypto.randomUUID());

  const running = phase.kind === "running";
  // Without a filter the count comes from the collection's statistics, which are approximate.
  const about = filter ? "" : "about ";

  const handleExport = async () => {
    const chosen = FORMATS.find((candidate) => candidate.id === format) ?? FORMATS[0];
    setError(null);

    let path: string | null;

    try {
      path = await save({
        title: `Export ${collection}`,
        defaultPath: `${collection}.${chosen.extension}`,
        filters: [{ name: chosen.filter, extensions: [chosen.extension] }],
      });
    } catch (cause) {
      setError(errorMessage(cause, "Failed to open the save dialog"));
      return;
    }

    // The save dialog was dismissed.
    if (!path) return;

    setPhase({ kind: "running", documents: 0, cancelling: false });

    try {
      const summary = await mongoApiService.exportDocuments(
        connectionId,
        database,
        collection,
        { filter, sort, format, path, operationId: operationId.current },
        (documents) => setPhase((current) => (current.kind === "running" ? { ...current, documents } : current)),
      );

      setPhase({ kind: "done", path, documents: summary.documents, cancelled: summary.cancelled });
    } catch (cause) {
      setPhase({ kind: "choosing" });
      setError(errorMessage(cause, "The export failed"));
    }
  };

  const handleCancel = () => {
    setPhase((current) => (current.kind === "running" ? { ...current, cancelling: true } : current));
    void mongoApiService.cancelOperation(operationId.current).catch(() => {
      // If the request can't be delivered the export simply runs to the end.
    });
  };

  return (
    <Dialog
      open
      // Closing would hide an export that keeps running: it has to be cancelled first.
      onClose={() => !running && onClose()}
      title={`Export ${collection}`}
      description="Saves the documents you are looking at to a file: every match, not just the current page."
    >
      {phase.kind === "choosing" && (
        <>
          <div className="space-y-3 px-5 py-4">
            <div className="rounded-md border px-3 py-2 text-xs">
              <p className="text-muted">
                {description === null
                  ? "All documents"
                  : sort && !filter
                    ? "All documents, in this order"
                    : "Documents matching"}
                {total !== null && (
                  <span className="text-subtle">
                    {" "}
                    · {about}
                    {total.toLocaleString(LOCALE)}
                  </span>
                )}
              </p>
              {description !== null && <p className="mt-1 font-mono break-words">{description}</p>}
            </div>

            <fieldset className="space-y-1">
              <legend className="mb-1.5 text-xs font-medium text-muted">Format</legend>
              {FORMATS.map((option) => (
                <label key={option.id} className="flex cursor-pointer items-start gap-2 rounded px-1 py-1 hover:bg-hover">
                  <input
                    type="radio"
                    name="export-format"
                    className="mt-0.5 size-3.5 shrink-0 accent-[var(--accent)]"
                    checked={format === option.id}
                    onChange={() => setFormat(option.id)}
                  />
                  <span>
                    {option.label}
                    <span className="block text-xs text-subtle">{option.hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>

            <p className="min-h-5 text-xs break-words text-danger" role="status">
              {error}
            </p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void handleExport()}>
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
              <span>{phase.cancelling ? "Cancelling…" : "Exporting…"}</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-hover">
              <div
                className="h-full rounded-full bg-accent transition-[width]"
                // The total may be an estimate, so the bar never claims more than it knows.
                style={{ width: total ? `${Math.min((phase.documents / total) * 100, 100)}%` : "0%" }}
              />
            </div>
            <p className="text-xs text-muted">
              {phase.documents.toLocaleString(LOCALE)}
              {total !== null && ` of ${about}${total.toLocaleString(LOCALE)}`} documents written
            </p>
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
            {phase.cancelled ? (
              <p>Export cancelled. No file was written.</p>
            ) : (
              <>
                <p className="flex items-center gap-2">
                  <CircleCheck className="size-4 shrink-0 text-accent" />
                  Exported {phase.documents.toLocaleString(LOCALE)} {phase.documents === 1 ? "document" : "documents"}.
                </p>
                <p className="font-mono text-xs break-all text-muted">{phase.path}</p>
              </>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            {!phase.cancelled && <ShowInFolder path={phase.path} />}
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
