import { useState, type FormEvent, type KeyboardEvent } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Textarea } from "../../components/ui/field";
import { errorMessage } from "../../lib/format";
import type { EJson } from "../../services/mongoApiService";
import { parseDocumentText } from "./edit";

type EJsonDocument = { [key: string]: EJson };

interface DocumentEditorDialogProps {
  collection: string;
  // What the editor starts from: a template for a new document, or the document being edited.
  initial: EJsonDocument;
  // True when an existing document is being changed rather than a new one created.
  editing?: boolean;
  onClose: () => void;
  // Rejects with the reason when the document could not be saved.
  onSave: (document: EJsonDocument) => Promise<void>;
}

// A whole document as Extended JSON text, for inserting a new one or rewriting an existing one.
export function DocumentEditorDialog({ collection, initial, editing, onClose, onSave }: DocumentEditorDialogProps) {
  const [original] = useState(() => (Object.keys(initial).length > 0 ? JSON.stringify(initial, null, 2) : "{\n  \n}"));
  const [text, setText] = useState(original);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const parsed = parseDocumentText(text);
  // An edit that changes nothing has nothing to save.
  const ready = parsed.ok && !(editing && text === original);

  const save = async () => {
    if (!parsed.ok || !ready || saving) return;

    setSaving(true);
    setSaveError(null);

    try {
      await onSave(parsed.document);
    } catch (error) {
      setSaveError(errorMessage(error, editing ? "Failed to save the document" : "Failed to insert the document"));
    }

    // A save declined at a production confirmation leaves the dialog open, ready to try again.
    setSaving(false);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void save();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void save();
    }
  };

  return (
    <Dialog
      open
      wide={editing}
      onClose={() => !saving && onClose()}
      title={editing ? "Edit document" : "Insert document"}
      description={
        editing
          ? `A document of ${collection}, as Extended JSON. Its _id can't be changed.`
          : `New document in ${collection}. Leave out _id to have one generated.`
      }
    >
      <form onSubmit={handleSubmit}>
        <div className="space-y-2 px-5 py-4">
          <Textarea
            autoFocus
            aria-label="Document"
            rows={editing ? 20 : 14}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setSaveError(null);
            }}
            onKeyDown={handleKeyDown}
            spellCheck={false}
            className="font-mono text-xs leading-relaxed"
          />
          <p className="min-h-5 text-xs break-words text-danger" role="status">
            {saveError ?? (parsed.ok ? null : parsed.error)}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
          <span className="mr-auto text-xs text-subtle">Ctrl Enter to {editing ? "save" : "insert"}</span>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!ready || saving}>
            {editing ? (saving ? "Saving…" : "Save") : saving ? "Inserting…" : "Insert"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
