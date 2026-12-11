import { open } from "@tauri-apps/plugin-dialog";
import { CircleAlert, CircleCheck, FolderOpen, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { announceChange } from "../../lib/collectionEvents";
import { cn } from "../../lib/cn";
import { errorMessage, formatBytes, LOCALE } from "../../lib/format";
import {
  mongoApiService,
  type DocumentsImport,
  type DocumentsImportProgress,
  type DocumentsImportSummary,
  type EJson,
  type FieldKind,
  type FieldMapping,
  type FileFormat,
  type FileInfo,
  type ImportMode,
} from "../../services/mongoApiService";
import { ChipValue } from "../documents/FilterBar";
import { initialMapping, KIND_LABEL, MODE_LABEL, mappingProblem, targetNames } from "./importMapping";
import { useUnsavedWork } from "../../app/unsaved";
import { useJob } from "../activity/jobs";
import { formatShell } from "../../lib/shellSyntax";

const selectClass =
  "h-7 rounded-md border bg-app px-1.5 text-xs text-fg focus-visible:border-accent focus-visible:outline-none";
const DELIMITERS: { value: string; label: string }[] = [
  { value: ",", label: "Comma" },
  { value: ";", label: "Semicolon" },
  { value: "\t", label: "Tab" },
  { value: "|", label: "Vertical bar" },
];

type Phase =
  | { kind: "choosing" }
  | { kind: "running"; progress: DocumentsImportProgress | null; cancelling: boolean }
  | { kind: "done"; summary: DocumentsImportSummary };

type Preview = { document: EJson | null; error: string | null }[];

interface ImportDocumentsDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  // Asks before writing to a production connection.
  confirmWrites: boolean;
  onClose: () => void;
}

const plural = (count: number, noun: string, many = `${noun}s`) =>
  `${count.toLocaleString(LOCALE)} ${count === 1 ? noun : many}`;

// Loads the records of a JSON or CSV file into this collection, with fields chosen, renamed and typed,
// added as new documents or merged into matching ones.
export function ImportDocumentsDialog({
  connectionId,
  database,
  collection,
  confirmWrites,
  onClose,
}: ImportDocumentsDialogProps) {
  const [confirm, confirmDialog] = useConfirm();
  const [path, setPath] = useState<string | null>(null);
  const [info, setInfo] = useState<FileInfo | null>(null);
  const [mapping, setMapping] = useState<FieldMapping[]>([]);
  const [mode, setMode] = useState<ImportMode>("insert");
  const [key, setKey] = useState("_id");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "choosing" });
  useUnsavedWork(phase.kind === "running" ? "an import in progress" : null);
  useJob(
    phase.kind === "running"
      ? {
          title: `Import into ${collection}`,
          detail: `${(phase.progress?.records ?? 0).toLocaleString(LOCALE)} records read`,
          share: phase.progress?.size ? phase.progress.bytes / phase.progress.size : null,
        }
      : null,
  );
  const [error, setError] = useState<string | null>(null);
  const operationId = useRef(crypto.randomUUID());

  const inspect = async (file: string, format?: FileFormat, delimiter?: string) => {
    setError(null);
    try {
      const next = await mongoApiService.inspectDocumentsFile(file, format, delimiter);
      setPath(file);
      setInfo(next);
      setMapping(initialMapping(next));
    } catch (cause) {
      setError(errorMessage(cause, "Failed to read the file"));
    }
  };

  const chooseFile = async () => {
    const chosen = await open({
      title: `Import into ${collection}`,
      multiple: false,
      directory: false,
      filters: [{ name: "JSON or CSV", extensions: ["json", "jsonl", "ndjson", "csv", "tsv", "txt"] }],
    }).catch(() => null);
    if (typeof chosen === "string") await inspect(chosen);
  };

  const problem = info ? mappingProblem(mapping) : null;
  const keyFields = key
    .split(",")
    .map((field) => field.trim())
    .filter(Boolean);
  const request: DocumentsImport | null =
    path && info
      ? { path, format: info.format, delimiter: info.delimiter, mapping, mode, key: mode === "insert" ? [] : keyFields }
      : null;
  const requestKey = request ? JSON.stringify(request) : "";

  // The first records as they would be written, refreshed as the mapping changes.
  useEffect(() => {
    if (!request || problem) {
      setPreview(null);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      mongoApiService
        .previewDocumentsImport(request)
        .then((rows) => !cancelled && setPreview(rows))
        .catch(
          (cause) =>
            !cancelled && setPreview([{ document: null, error: errorMessage(cause, "Failed to read the file") }]),
        );
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // The request is compared by its content.
  }, [requestKey, problem]);

  const update = (index: number, changes: Partial<FieldMapping>) =>
    setMapping(mapping.map((field, position) => (position === index ? { ...field, ...changes } : field)));

  const run = async () => {
    if (!request) return;

    if (confirmWrites) {
      const approved = await confirm({
        title: "Import into production?",
        description: `The records of the file go into ${database}.${collection}, on a production connection.`,
        confirmLabel: "Import",
      });
      if (!approved) return;
    }

    setError(null);
    operationId.current = crypto.randomUUID();
    setPhase({ kind: "running", progress: null, cancelling: false });

    try {
      const summary = await mongoApiService.importDocuments(
        connectionId,
        database,
        collection,
        request,
        operationId.current,
        (progress) => setPhase((current) => (current.kind === "running" ? { ...current, progress } : current)),
      );
      setPhase({ kind: "done", summary });
      announceChange({ connectionId, database, collection }, operationId.current);
    } catch (cause) {
      setError(errorMessage(cause, "The import failed"));
      setPhase({ kind: "choosing" });
      announceChange({ connectionId, database, collection }, operationId.current);
    }
  };

  const cancel = () => {
    setPhase((current) => (current.kind === "running" ? { ...current, cancelling: true } : current));
    void mongoApiService.cancelOperation(operationId.current).catch(() => {
      // Already finished.
    });
  };

  return (
    <Dialog
      open
      onClose={() => phase.kind !== "running" && onClose()}
      wide="full"
      title={`Import into ${collection}`}
      description="Records of a JSON file (Extended JSON, an array or one document per line) or of a CSV file, with the fields you choose."
    >
      {phase.kind === "choosing" && (
        <div className="max-h-[72vh] space-y-4 overflow-y-auto px-5 py-4 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => void chooseFile()}>
              <FolderOpen className="size-3.5" />
              {path ? "Choose another file…" : "Choose file…"}
            </Button>
            {path && (
              <span className="min-w-0 truncate font-mono text-muted" title={path}>
                {path}
              </span>
            )}
          </div>

          {info && path && (
            <>
              <div className="flex flex-wrap items-center gap-3 text-muted">
                <label className="flex items-center gap-1.5">
                  Format
                  <select
                    className={selectClass}
                    value={info.format}
                    onChange={(event) => void inspect(path, event.target.value as FileFormat)}
                  >
                    <option value="json">JSON</option>
                    <option value="csv">CSV</option>
                  </select>
                </label>
                {info.format === "csv" && (
                  <label className="flex items-center gap-1.5">
                    Values separated by
                    <select
                      className={selectClass}
                      value={info.delimiter}
                      onChange={(event) => void inspect(path, "csv", event.target.value)}
                    >
                      {DELIMITERS.map((delimiter) => (
                        <option key={delimiter.label} value={delimiter.value}>
                          {delimiter.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <span>
                  {formatBytes(info.size)}; fields found in the first {plural(info.records, "record")}
                </span>
              </div>

              <div className="max-h-64 overflow-auto rounded-md border">
                <table className="w-full border-collapse">
                  <thead className="sticky top-0 bg-panel text-left text-muted">
                    <tr>
                      <th className="w-8 border-b px-2 py-1.5" />
                      <th className="border-b px-2 py-1.5 font-medium">In the file</th>
                      <th className="border-b px-2 py-1.5 font-medium">Field in the documents</th>
                      <th className="border-b px-2 py-1.5 font-medium">Type</th>
                      <th className="border-b px-2 py-1.5 font-medium">Values</th>
                    </tr>
                  </thead>
                  <tbody>
                    {mapping.map((field, index) => (
                      <tr key={field.source} className={cn("align-middle", !field.include && "opacity-50")}>
                        <td className="border-b px-2 py-1">
                          <input
                            type="checkbox"
                            aria-label={`Import ${field.source}`}
                            checked={field.include}
                            onChange={(event) => update(index, { include: event.target.checked })}
                            className="accent-[var(--accent)]"
                          />
                        </td>
                        <td className="max-w-40 truncate border-b px-2 py-1 font-mono">{field.source}</td>
                        <td className="border-b px-2 py-1">
                          <Input
                            aria-label={`Field for ${field.source}`}
                            value={field.target}
                            disabled={!field.include}
                            onChange={(event) => update(index, { target: event.target.value })}
                            className="h-7 w-48 font-mono text-xs"
                          />
                        </td>
                        <td className="border-b px-2 py-1">
                          <select
                            aria-label={`Type of ${field.source}`}
                            className={selectClass}
                            value={field.kind}
                            disabled={!field.include}
                            onChange={(event) => update(index, { kind: event.target.value as FieldKind })}
                          >
                            {(Object.keys(KIND_LABEL) as FieldKind[])
                              .filter((kind) => info.format === "json" || kind !== "keep")
                              .map((kind) => (
                                <option key={kind} value={kind}>
                                  {KIND_LABEL[kind]}
                                </option>
                              ))}
                          </select>
                        </td>
                        <td className="max-w-72 truncate border-b px-2 py-1 font-mono text-muted">
                          {info.fields[index]?.samples.map((sample, position) => (
                            <span key={position}>
                              {position > 0 && <span className="text-subtle">, </span>}
                              <ChipValue value={sample} />
                            </span>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-subtle">
                A dotted name, such as address.city, makes nested fields. Empty CSV values are left out. Fields that
                appear only later in a JSON file keep their name.
              </p>

              <fieldset className="space-y-1.5">
                <legend className="mb-1 text-muted">How the records go in</legend>
                {(Object.keys(MODE_LABEL) as ImportMode[]).map((value) => (
                  <label key={value} className="flex cursor-pointer items-start gap-2">
                    <input
                      type="radio"
                      name="import-mode"
                      checked={mode === value}
                      onChange={() => setMode(value)}
                      className="mt-0.5 accent-[var(--accent)]"
                    />
                    <span>
                      {MODE_LABEL[value].title}
                      <span className="ml-1.5 text-subtle">{MODE_LABEL[value].detail}</span>
                    </span>
                  </label>
                ))}
              </fieldset>

              {mode !== "insert" && (
                <div className="max-w-md space-y-1">
                  <Label htmlFor="import-key">Matching documents have the same</Label>
                  <Input
                    id="import-key"
                    list="import-targets"
                    value={key}
                    onChange={(event) => setKey(event.target.value)}
                    className="h-8 font-mono text-xs"
                  />
                  <datalist id="import-targets">
                    {targetNames(mapping).map((name) => (
                      <option key={name} value={name} />
                    ))}
                  </datalist>
                  <p className="text-subtle">_id, or fields such as email; separate several with commas.</p>
                </div>
              )}

              <div className="space-y-1">
                <p className="text-muted">The first records as they will be written</p>
                {problem ? (
                  <p className="text-danger">{problem}</p>
                ) : !preview ? (
                  <p className="flex items-center gap-1.5 text-muted">
                    <LoaderCircle className="size-3.5 animate-spin" />
                    Reading…
                  </p>
                ) : (
                  <ol className="max-h-48 divide-y overflow-auto rounded-md border">
                    {preview.map((row, index) => (
                      <li key={index} className="flex gap-2 px-2 py-1 font-mono">
                        <span className="w-5 shrink-0 text-right text-subtle">{index + 1}</span>
                        {row.error ? (
                          <span className="text-danger">{row.error}</span>
                        ) : (
                          // Written as in the shell, ObjectId(…) and ISODate(…) rather than canonical Extended JSON.
                          <span className="min-w-0 break-words whitespace-pre-wrap">{formatShell(row.document)}</span>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </>
          )}

          {error && <p className="break-words text-danger">{error}</p>}
        </div>
      )}

      {phase.kind === "running" && (
        <div className="space-y-3 px-5 py-6 text-xs" role="status">
          <p className="flex items-center gap-2">
            <LoaderCircle className="size-4 animate-spin text-muted" />
            {phase.cancelling ? "Stopping…" : `${plural(phase.progress?.records ?? 0, "record")} read`}
          </p>
          <div className="h-1.5 overflow-hidden rounded-full bg-hover">
            <div
              className="h-full rounded-full bg-accent transition-[width]"
              style={{
                width:
                  phase.progress && phase.progress.size > 0
                    ? `${Math.min((phase.progress.bytes / phase.progress.size) * 100, 100)}%`
                    : "0%",
              }}
            />
          </div>
        </div>
      )}

      {phase.kind === "done" && (
        <div className="space-y-2 px-5 py-6 text-xs" role="status">
          <p className="flex items-center gap-2 text-sm">
            {phase.summary.failed > 0 ? (
              <CircleAlert className="size-4 text-warning" />
            ) : (
              <CircleCheck className="size-4 text-accent" />
            )}
            {phase.summary.cancelled ? "Import stopped." : "Import finished."}
          </p>
          <p className="text-muted">
            {plural(phase.summary.records, "record")} read: {plural(phase.summary.inserted, "document")} added,{" "}
            {plural(phase.summary.updated, "document")} changed
            {phase.summary.unchanged > 0 && `, ${plural(phase.summary.unchanged, "document")} already up to date`}
            {phase.summary.skipped > 0 &&
              `, ${plural(phase.summary.skipped, "record")} left out (${mode === "update" ? "nothing matched" : "_id or a unique value already taken"})`}
            .
          </p>
          {phase.summary.failed > 0 && (
            <p className="break-words text-danger">
              {plural(phase.summary.failed, "record")} refused. The first: {phase.summary.firstFailure}
            </p>
          )}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
        {phase.kind === "running" ? (
          <Button disabled={phase.cancelling} onClick={cancel}>
            Cancel import
          </Button>
        ) : phase.kind === "done" ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!request || problem !== null || (mode !== "insert" && keyFields.length === 0)}
              onClick={() => void run()}
            >
              Import
            </Button>
          </>
        )}
      </div>
      {confirmDialog}
    </Dialog>
  );
}
