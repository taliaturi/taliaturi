import { AlertTriangle } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Button } from "../../components/ui/button";
import { errorMessage } from "../../lib/format";
import type { EJson } from "../../services/mongoApiService";
import { changeCount, parseDraft, type CompositeDraft } from "./composite";
import { conflicts, documentDraft, insertInDocument, isChangedSince, rebase, type FieldConflict } from "./documentEdit";
import { CompositeFields, FocusRowContext, valueSummary } from "./TypedValueFields";
import { useUnsavedWork } from "../../app/unsaved";

type EJsonDocument = { [key: string]: EJson };

interface DocumentEditorProps {
  document: EJsonDocument;
  onCancel: () => void;
  // Saves `edited` over `expected`; rejects with the reason when it could not.
  onSave: (edited: EJsonDocument, expected: EJsonDocument) => Promise<void>;
  // The document as it is now on the server, or null when it is gone.
  loadCurrent: () => Promise<EJsonDocument | null>;
  // Opens with an empty field before or after the value at a location ("a.b.0"), ready to be filled in.
  insert?: { location: string; position: "before" | "after" };
}

// What stopped a save: a plain failure, or fields changed elsewhere in the meantime.
type Problem =
  | { kind: "error"; message: string }
  | { kind: "conflict"; current: EJsonDocument; conflicts: FieldConflict[] }
  | { kind: "deleted" };

const shown = (value: EJson | undefined) => (value === undefined ? "missing" : valueSummary(value));

// A document's fields edited where it is shown: names, values and types change in place, changed rows
// are marked and can be reverted one by one, and Update saves every change at once.
export function DocumentEditor({ document: opened, onCancel, onSave, loadCurrent, insert }: DocumentEditorProps) {
  // The document as it was when editing started, even if the list shows a newer version meanwhile.
  const [document] = useState(opened);
  const [start] = useState(() => {
    const draft = documentDraft(document);
    const inserted = insert && insertInDocument(draft, insert.location, insert.position);
    return inserted ?? { composite: draft, id: null };
  });
  const [composite, setComposite] = useState<CompositeDraft>(start.composite);
  const form = useRef<HTMLFormElement>(null);

  // Coming from the table, the document may be far down the list; a field inserted from a menu takes
  // the focus, which brings it into view by itself.
  useEffect(() => {
    if (start.id === null) form.current?.scrollIntoView({ block: "nearest" });
  }, [start.id]);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);

  const parsed = parseDraft({ type: "JSON", text: "", composite });
  const count = changeCount(composite);
  useUnsavedWork(count > 0 ? "changes to a document not yet saved" : null);
  const edited: EJsonDocument | null =
    parsed.ok && typeof parsed.value === "object" && parsed.value !== null && !Array.isArray(parsed.value)
      ? { _id: document._id, ...parsed.value }
      : null;

  const save = async (next: EJsonDocument, expected: EJsonDocument) => {
    setSaving(true);
    setProblem(null);

    try {
      await onSave(next, expected);
    } catch (cause) {
      const message = errorMessage(cause, "Failed to save the document");

      if (!isChangedSince(message)) {
        setProblem({ kind: "error", message });
      } else {
        try {
          const current = await loadCurrent();
          setProblem(
            current
              ? { kind: "conflict", current, conflicts: conflicts(document, next, current) }
              : { kind: "deleted" },
          );
        } catch {
          setProblem({ kind: "error", message });
        }
      }
    }

    setSaving(false);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (edited && count > 0 && !saving) void save(edited, document);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !saving) {
      event.preventDefault();
      onCancel();
    } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (edited && count > 0 && !saving) void save(edited, document);
    }
  };

  return (
    <form ref={form} onSubmit={handleSubmit} onKeyDown={handleKeyDown} className="space-y-2 px-2 py-1 font-sans">
      <div className="flex items-center gap-2 font-mono text-xs">
        <span className="text-muted">_id:</span>
        <span className="truncate">{valueSummary(document._id)}</span>
        <span className="ml-auto font-sans text-xs text-subtle">Editing · Esc to cancel, Ctrl Enter to save</span>
      </div>

      <FocusRowContext.Provider value={start.id}>
        <CompositeFields bare composite={composite} onChange={setComposite} />
      </FocusRowContext.Provider>

      {problem?.kind === "conflict" && (
        <div role="alert" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs">
          <p className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="size-3.5 text-warning" />
            {problem.conflicts.length > 0
              ? "These fields were changed elsewhere since you opened the document:"
              : "The document was changed elsewhere, but not in the fields you changed."}
          </p>
          {problem.conflicts.length > 0 && (
            <table className="w-full font-mono text-xs">
              <thead className="text-left font-sans text-subtle">
                <tr>
                  <th className="pr-3 font-normal">Field</th>
                  <th className="pr-3 font-normal">When you opened it</th>
                  <th className="pr-3 font-normal">Now</th>
                  <th className="font-normal">Yours</th>
                </tr>
              </thead>
              <tbody>
                {problem.conflicts.map((conflict) => (
                  <tr key={conflict.field}>
                    <td className="max-w-32 truncate pr-3">{conflict.field}</td>
                    <td className="max-w-40 truncate pr-3 text-subtle">{shown(conflict.read)}</td>
                    <td className="max-w-40 truncate pr-3">{shown(conflict.now)}</td>
                    <td className="max-w-40 truncate">{shown(conflict.mine)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" className="h-7 text-xs" onClick={onCancel}>
              Discard my changes
            </Button>
            <Button
              className="h-7 text-xs"
              disabled={!edited || saving}
              onClick={() => edited && void save(rebase(document, edited, problem.current), problem.current)}
            >
              {problem.conflicts.length > 0 ? "Save mine over them" : "Save my changes"}
            </Button>
          </div>
        </div>
      )}
      {problem?.kind === "deleted" && (
        <p role="alert" className="text-xs text-danger">
          The document was deleted elsewhere since you opened it.
        </p>
      )}

      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-xs break-words" role="status">
          {problem?.kind === "error" ? (
            <span className="text-danger">{problem.message}</span>
          ) : !parsed.ok ? (
            <span className="text-danger">{parsed.error}</span>
          ) : (
            <span className="text-subtle">
              {count === 0 ? "No changes" : `${count} change${count === 1 ? "" : "s"}`}
            </span>
          )}
        </p>
        <Button variant="ghost" className="h-7 text-xs" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="primary"
          className="h-7 text-xs"
          disabled={!edited || count === 0 || saving || problem?.kind === "deleted"}
        >
          {saving ? "Saving…" : "Update"}
        </Button>
      </div>
    </form>
  );
}
