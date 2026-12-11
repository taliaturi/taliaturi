import { TriangleAlert } from "lucide-react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { classify, summarize } from "../../lib/ejson";
import type { EJson, WritePreview } from "../../services/mongoApiService";
import { valueAt } from "../documents/edit";
import type { Doc } from "../timeline/timeline";
import { changesOf, destructive, summary } from "./dryRun";

// A statement about to run, with what it would do, or why that couldn't be worked out.
export interface PlannedWrite {
  text: string;
  preview: WritePreview | null;
  error: string | null;
}

interface DryRunDialogProps {
  writes: PlannedWrite[];
  production: boolean;
  onRun: () => void;
  onCancel: () => void;
}

const short = (value: EJson | undefined) => (value === undefined ? "—" : summarize(classify(value)));
const isDoc = (value: EJson | null): value is Doc =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A few fields of a document, to recognise it.
function glimpse(document: Doc): string {
  return Object.entries(document)
    .slice(0, 4)
    .map(([key, value]) => `${key}: ${short(value)}`)
    .join(", ");
}

function Samples({ preview }: { preview: WritePreview }) {
  const changes = changesOf(preview);
  const shown = preview.samples.length;
  const unchanged = changes.filter((change) => change.paths.length === 0).length;

  if (preview.action === "update" || preview.action === "replace") {
    if (preview.unknownAfter) {
      return (
        <p className="text-muted">
          What they would become can't be shown: {preview.unknownAfter}. The first {shown} it would change:{" "}
          <span className="font-mono">
            {preview.samples.map((sample) => (isDoc(sample.before) ? short(sample.before._id) : "")).join(", ")}
          </span>
        </p>
      );
    }
    return (
      <div className="space-y-1.5">
        <p className="text-muted">
          The first {shown}, field by field
          {unchanged > 0 && ` (${unchanged} already as ${unchanged === 1 ? "it" : "they"} would be)`}:
        </p>
        <ul className="space-y-1 font-mono">
          {preview.samples.map((sample, index) => {
            const { id, paths } = changes[index];
            return (
              <li key={index} className="rounded border bg-app px-2 py-1">
                <span className="text-subtle">_id {short(id)}</span>
                {paths.length === 0 ? (
                  <span className="ml-2 font-sans text-subtle">no change</span>
                ) : (
                  paths.map((path) => (
                    <div key={path} className="break-all">
                      <span className="text-muted">{path}: </span>
                      <span className="text-danger line-through">
                        {isDoc(sample.before) ? short(valueAt(sample.before, path)) : "—"}
                      </span>
                      {" → "}
                      <span className="text-accent">
                        {isDoc(sample.after) ? short(valueAt(sample.after, path)) : "—"}
                      </span>
                    </div>
                  ))
                )}
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  if (shown === 0) return null;
  const which = preview.action === "delete" ? "before" : "after";
  return (
    <div className="space-y-1.5">
      <p className="text-muted">
        {preview.action === "delete" ? `The first ${shown} it would delete:` : `The first ${shown} it would insert:`}
      </p>
      <ul className="space-y-1 font-mono">
        {preview.samples.map((sample, index) => {
          const document = sample[which];
          return (
            <li key={index} className="truncate rounded border bg-app px-2 py-1">
              {isDoc(document) ? glimpse(document) : "—"}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// What the statements about to run would do, worked out without doing it: how many documents, and how the first
// ones would change. Nothing has been written yet; Run writes.
export function DryRunDialog({ writes, production, onRun, onCancel }: DryRunDialogProps) {
  const dangerous = writes.some((write) => write.preview && destructive(write.preview));

  return (
    <Dialog
      open
      wide
      onClose={onCancel}
      title={writes.length === 1 ? "What this would do" : `What these ${writes.length} statements would do`}
      description="Worked out without changing anything. Nothing is written until you run it."
    >
      <div className="max-h-[65vh] space-y-4 overflow-y-auto px-5 py-4 text-xs">
        {production && (
          <p className="flex items-center gap-2 rounded-md bg-danger/10 px-3 py-2 text-danger">
            <TriangleAlert className="size-4 shrink-0" />
            This is a production connection.
          </p>
        )}
        {writes.length > 1 && (
          <p className="text-muted">Each is worked out on the data as it is now, before the others run.</p>
        )}
        {writes.map((write, index) => (
          <section key={index} className="space-y-2">
            <pre className="truncate rounded bg-app px-2 py-1 font-mono text-muted">{write.text.split("\n")[0]}</pre>
            {write.preview ? (
              <>
                <p className="text-sm font-medium text-fg">{summary(write.preview)}</p>
                <Samples preview={write.preview} />
              </>
            ) : (
              <p className="text-muted">
                {write.error
                  ? `What it would do couldn't be worked out: ${write.error}`
                  : "What it would do isn't worked out for this kind of statement."}
              </p>
            )}
          </section>
        ))}
      </div>
      <div className="flex justify-end gap-2 border-t px-5 py-3">
        <Button variant="ghost" autoFocus onClick={onCancel}>
          Cancel
        </Button>
        <Button variant={dangerous ? "danger" : "primary"} onClick={onRun}>
          {production ? "Run on production" : "Run"}
        </Button>
      </div>
    </Dialog>
  );
}
