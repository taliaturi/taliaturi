import { useState, type FormEvent, type KeyboardEvent } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Textarea } from "../../components/ui/field";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import type { EJson } from "../../services/mongoApiService";
import { useUnsavedWork } from "../../app/unsaved";
import { parseDraft, type CompositeDraft } from "./composite";
import { parseDocumentText } from "./edit";
import type { FieldInfo } from "./filter";
import { draftOfDocument, templateDraft, withoutUntouched } from "./insertDraft";
import { CompositeFields } from "./TypedValueFields";

type EJsonDocument = { [key: string]: EJson };
type Mode = "fields" | "json";
type Parsed = { ok: true; document: EJsonDocument } | { ok: false; error: string };

interface InsertDocumentDialogProps {
  collection: string;
  // The fields the collection's documents have, offered as rows to fill in.
  fields: FieldInfo[];
  onClose: () => void;
  // Rejects with the reason when the document could not be inserted.
  onInsert: (document: EJsonDocument) => Promise<void>;
}

// A new document, filled in field by field with each value's type, or written as Extended JSON.
export function InsertDocumentDialog({ collection, fields, onClose, onInsert }: InsertDocumentDialogProps) {
  const [template] = useState(() => templateDraft(fields));
  const [composite, setComposite] = useState<CompositeDraft>(template);
  const [mode, setMode] = useState<Mode>("fields");
  const [text, setText] = useState("");
  const [modeError, setModeError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const fromFields = (): Parsed => {
    const parsed = parseDraft({ type: "JSON", text: "", composite: withoutUntouched(composite, template) });
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return { ok: true, document: parsed.value as EJsonDocument };
  };
  const parsed: Parsed = mode === "fields" ? fromFields() : parseDocumentText(text);
  const empty = parsed.ok && Object.keys(parsed.document).length === 0;
  const touched = mode === "json" ? text.trim() !== "" : composite !== template;
  useUnsavedWork(touched ? "a document being written" : null);

  const switchTo = (next: Mode) => {
    setModeError(null);
    if (next === mode) return;

    if (next === "json") {
      // The JSON holds what the fields would insert.
      const current = fromFields();
      if (!current.ok) {
        setModeError(`Fix this first: ${current.error}`);
        return;
      }
      setText(JSON.stringify(current.document, null, 2));
    } else {
      const read = parseDocumentText(text.trim() === "" ? "{}" : text);
      if (!read.ok) {
        setModeError(`The JSON can't be shown as fields: ${read.error}`);
        return;
      }
      setComposite(Object.keys(read.document).length > 0 ? draftOfDocument(read.document) : template);
    }
    setMode(next);
  };

  const insert = async () => {
    if (!parsed.ok || empty || saving) return;
    setSaving(true);
    setSaveError(null);

    try {
      await onInsert(parsed.document);
    } catch (error) {
      setSaveError(errorMessage(error, "Failed to insert the document"));
    }

    // Declined at a production confirmation, the dialog stays open to try again.
    setSaving(false);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void insert();
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void insert();
    }
  };

  const problem =
    saveError ?? modeError ?? (parsed.ok ? (empty && touched ? "Fill in at least one field" : null) : parsed.error);

  return (
    <Dialog
      open
      wide
      onClose={() => !saving && onClose()}
      title="Insert document"
      description={`New document in ${collection}. Fields left empty are not inserted, and an _id is generated.`}
    >
      <form onSubmit={handleSubmit} onKeyDown={handleKeyDown}>
        <div className="space-y-3 px-5 py-4">
          <div className="flex items-center gap-1 text-xs" role="group" aria-label="How to write the document">
            {(
              [
                ["fields", "Fields"],
                ["json", "Extended JSON"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={mode === id}
                onClick={() => switchTo(id)}
                className={cn(
                  "h-6 rounded px-2",
                  mode === id ? "bg-selected text-fg" : "text-muted hover:bg-hover hover:text-fg",
                )}
              >
                {label}
              </button>
            ))}
          </div>

          {mode === "fields" ? (
            <div className="max-h-[55vh] overflow-y-auto pr-1">
              <CompositeFields bare autoFocus composite={composite} onChange={setComposite} />
            </div>
          ) : (
            <Textarea
              autoFocus
              aria-label="Document"
              rows={16}
              value={text}
              placeholder={'{\n  "name": "Ada"\n}'}
              onChange={(event) => {
                setText(event.target.value);
                setSaveError(null);
              }}
              spellCheck={false}
              className="font-mono text-xs leading-relaxed"
            />
          )}

          <p className="min-h-5 text-xs break-words text-danger" role="status">
            {problem}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
          <span className="mr-auto text-xs text-subtle">Ctrl Enter to insert</span>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!parsed.ok || empty || saving}>
            {saving ? "Inserting…" : "Insert"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
