import { LoaderCircle, TriangleAlert } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { errorMessage, LOCALE } from "../../lib/format";
import {
  type BulkAction,
  type BulkPreview,
  type BulkResult,
  type ConvertTarget,
  type EJson,
} from "../../services/mongoApiService";
import type { FieldInfo } from "./filter";
import { ChipValue } from "./FilterBar";
import { parseDraft, TypedValueFields, type TypedDraft } from "./TypedValueFields";

type ActionKind = BulkAction["kind"];

const ACTIONS: { kind: ActionKind; label: string }[] = [
  { kind: "setValue", label: "Set a value" },
  { kind: "renameField", label: "Rename a field" },
  { kind: "removeField", label: "Remove a field" },
  { kind: "convertType", label: "Convert a type" },
];

const TARGETS: { id: ConvertTarget; label: string }[] = [
  { id: "string", label: "String" },
  { id: "int", label: "Int32" },
  { id: "long", label: "Int64" },
  { id: "double", label: "Double" },
  { id: "decimal", label: "Decimal128" },
  { id: "bool", label: "Boolean" },
  { id: "date", label: "Date" },
  { id: "objectId", label: "ObjectId" },
];

const PREVIEW_DELAY_MS = 400;
const selectClass = "h-8 w-full rounded-md border bg-app px-2 text-[13px] text-fg focus-visible:border-accent focus-visible:outline-none";

type Preview = { status: "idle" } | { status: "loading" } | { status: "error"; message: string } | { status: "ready"; preview: BulkPreview };

interface BulkChangeDialogProps {
  collection: string;
  fields: FieldInfo[];
  // The applied filter as Extended JSON text, and how to say it in words; empty for the whole collection.
  filter: string;
  filterDescription: string | null;
  // Resolves to whether the change may go ahead, e.g. after a confirmation on production.
  approve: (action: string) => Promise<boolean>;
  preview: (filter: string, action: BulkAction) => Promise<BulkPreview>;
  apply: (filter: string, action: BulkAction, label: string) => Promise<BulkResult>;
  onClose: () => void;
}

function label(action: BulkAction): string {
  switch (action.kind) {
    case "setValue":
      return `Set ${action.path}`;
    case "removeField":
      return `Remove ${action.path}`;
    case "renameField":
      return `Rename ${action.path} to ${action.to}`;
    case "convertType":
      return `Convert ${action.path} to ${TARGETS.find((target) => target.id === action.to)?.label ?? action.to}`;
  }
}

function Cell({ value }: { value: EJson | undefined }) {
  return value === undefined ? <span className="text-subtle">missing</span> : <ChipValue value={value} />;
}

// One change applied to every document of the current filter, previewed before it is made.
export function BulkChangeDialog({
  collection,
  fields,
  filter,
  filterDescription,
  approve,
  preview: loadPreview,
  apply,
  onClose,
}: BulkChangeDialogProps) {
  const [kind, setKind] = useState<ActionKind>("setValue");
  const [path, setPath] = useState("");
  const [draft, setDraft] = useState<TypedDraft>({ type: "String", text: "" });
  const [newName, setNewName] = useState("");
  // Whether a Set also gives the field to documents that don't have it.
  const [addMissing, setAddMissing] = useState(false);
  const [target, setTarget] = useState<ConvertTarget>("int");
  const [preview, setPreview] = useState<Preview>({ status: "idle" });
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const field = path.trim();
  const parsedValue = parseDraft(draft);

  const action: BulkAction | null = (() => {
    if (!field) return null;

    switch (kind) {
      case "setValue":
        return parsedValue.ok ? { kind, path: field, value: JSON.stringify(parsedValue.value), addMissing } : null;
      case "removeField":
        return { kind, path: field };
      case "renameField":
        return newName.trim() ? { kind, path: field, to: newName.trim() } : null;
      case "convertType":
        return { kind, path: field, to: target };
    }
  })();

  const actionKey = action ? JSON.stringify(action) : "";

  // The preview follows the form, a moment after it stops changing.
  useEffect(() => {
    if (!action) {
      setPreview({ status: "idle" });
      return;
    }

    let cancelled = false;
    setPreview({ status: "loading" });

    const timer = window.setTimeout(() => {
      loadPreview(filter, action)
        .then((next) => !cancelled && setPreview({ status: "ready", preview: next }))
        .catch((cause) => !cancelled && setPreview({ status: "error", message: errorMessage(cause, "Failed to preview") }));
    }, PREVIEW_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // `action` is rebuilt on every render; its text says when it really changed.
  }, [actionKey, filter]);

  const matched = preview.status === "ready" ? preview.preview.matched : 0;
  const ready = action !== null && preview.status === "ready" && matched > 0 && !applying;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || !action) return;
    if (!(await approve(`${label(action)} in ${matched} documents`))) return;

    setApplying(true);
    setApplyError(null);

    try {
      await apply(filter, action, label(action));
      onClose();
    } catch (cause) {
      setApplyError(errorMessage(cause, "Failed to change the documents"));
      setApplying(false);
    }
  };

  const samples = preview.status === "ready" ? preview.preview.samples : [];
  const columns = [...new Set(samples.flatMap((sample) => [...Object.keys(sample.before), ...Object.keys(sample.after)]))].filter(
    (column) => column !== "_id",
  );

  return (
    <Dialog
      open
      wide
      onClose={() => !applying && onClose()}
      title="Change documents"
      description={
        filterDescription
          ? `Every document of ${collection} matching: ${filterDescription}`
          : `Every document of ${collection}: there is no filter.`
      }
    >
      <form onSubmit={(event) => void handleSubmit(event)}>
        <div className="space-y-3 px-5 py-4">
          <div className="flex gap-1" role="radiogroup" aria-label="Change">
            {ACTIONS.map((entry) => (
              <button
                key={entry.kind}
                type="button"
                role="radio"
                aria-checked={kind === entry.kind}
                onClick={() => setKind(entry.kind)}
                className={
                  kind === entry.kind
                    ? "h-7 rounded-md bg-selected px-2.5 text-xs text-fg"
                    : "h-7 rounded-md px-2.5 text-xs text-muted hover:bg-hover hover:text-fg"
                }
              >
                {entry.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-[1fr_1.4fr] gap-3">
            <div>
              <Label htmlFor="bulk-field">Field</Label>
              <Input
                id="bulk-field"
                autoFocus
                list="bulk-fields"
                value={path}
                onChange={(event) => setPath(event.target.value)}
                placeholder="e.g. status or customer.email"
                spellCheck={false}
                className="font-mono text-xs"
              />
              <datalist id="bulk-fields">
                {fields
                  .filter((entry) => entry.path !== "_id")
                  .map((entry) => (
                    <option key={entry.path} value={entry.path} />
                  ))}
              </datalist>
            </div>

            <div>
              {kind === "setValue" && (
                <>
                  <Label>New value</Label>
                  <TypedValueFields draft={draft} onChange={setDraft} />
                  {!parsedValue.ok && (draft.text !== "" || draft.composite) && <p className="mt-1 text-xs text-danger">{parsedValue.error}</p>}
                  <Label htmlFor="bulk-missing" className="mt-2">
                    Where the field is missing
                  </Label>
                  <select
                    id="bulk-missing"
                    value={addMissing ? "add" : "leave"}
                    onChange={(event) => setAddMissing(event.target.value === "add")}
                    className={selectClass}
                  >
                    <option value="leave">Leave those documents alone</option>
                    <option value="add">Add the field to them</option>
                  </select>
                </>
              )}
              {kind === "renameField" && (
                <>
                  <Label htmlFor="bulk-new-name">New name</Label>
                  <Input
                    id="bulk-new-name"
                    value={newName}
                    onChange={(event) => setNewName(event.target.value)}
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                </>
              )}
              {kind === "convertType" && (
                <>
                  <Label htmlFor="bulk-target">Convert to</Label>
                  <select
                    id="bulk-target"
                    value={target}
                    onChange={(event) => setTarget(event.target.value as ConvertTarget)}
                    className={selectClass}
                  >
                    {TARGETS.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.label}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>
          </div>

          <div className="min-h-28 rounded-md border bg-panel p-3 text-xs" role="status">
            {preview.status === "idle" && <p className="text-subtle">Choose a field to see what would change.</p>}
            {preview.status === "loading" && (
              <p className="flex items-center gap-1.5 text-muted">
                <LoaderCircle className="size-3.5 animate-spin" />
                Working out what would change…
              </p>
            )}
            {preview.status === "error" && <p className="break-words text-danger">{preview.message}</p>}
            {preview.status === "ready" && (
              <div className="space-y-2">
                <p>
                  <span className="font-semibold">{preview.preview.matched.toLocaleString(LOCALE)}</span>{" "}
                  {preview.preview.matched === 1 ? "document" : "documents"} will be changed.
                  {preview.preview.notConverted !== null && preview.preview.notConverted > 0 && (
                    <span className="text-danger">
                      {" "}
                      {preview.preview.notConverted.toLocaleString(LOCALE)} of their values can't be converted and will stay as
                      they are.
                    </span>
                  )}
                </p>
                {preview.preview.missing !== null && preview.preview.missing > 0 && (
                  <p className="text-muted">
                    {preview.preview.missing.toLocaleString(LOCALE)} {preview.preview.missing === 1 ? "document doesn't" : "documents don't"}{" "}
                    have {field}: {addMissing ? "they will get it, and are counted above." : "they are left alone, and not counted above."}
                  </p>
                )}
                {!preview.preview.undoable && (
                  <p className="flex items-center gap-1.5 text-danger">
                    <TriangleAlert className="size-3.5 shrink-0" />
                    More than 10,000 documents: this change can't be undone.
                  </p>
                )}
                {samples.length > 0 && (
                  <table className="w-full border-separate border-spacing-0 font-mono">
                    <thead>
                      <tr className="text-left font-sans text-muted">
                        <th className="pr-3 pb-1 font-medium">_id</th>
                        {columns.map((column) => (
                          <th key={column} className="pr-3 pb-1 font-medium">
                            {column}: before → after
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {samples.map((sample) => (
                        <tr key={JSON.stringify(sample.before._id)}>
                          <td className="max-w-40 truncate pr-3 align-top">
                            <ChipValue value={sample.before._id} />
                          </td>
                          {columns.map((column) => (
                            <td key={column} className="max-w-72 truncate pr-3 align-top">
                              <Cell value={sample.before[column]} /> <span className="text-subtle">→</span>{" "}
                              <Cell value={sample.after[column]} />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {preview.preview.matched > samples.length && samples.length > 0 && (
                  <p className="font-sans text-subtle">The first {samples.length} of them, in _id order.</p>
                )}
              </div>
            )}
          </div>
          {applyError && <p className="text-xs break-words text-danger">{applyError}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
          <Button variant="ghost" disabled={applying} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={!ready}>
            {applying
              ? "Changing…"
              : matched > 0
                ? `Change ${matched.toLocaleString(LOCALE)} ${matched === 1 ? "document" : "documents"}`
                : "Change documents"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
