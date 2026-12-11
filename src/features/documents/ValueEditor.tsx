import { AlertTriangle, ArrowRight } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/field";
import { Popover, PopoverAnchor, PopoverContent } from "../../components/ui/popover";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import type { EJson } from "../../services/mongoApiService";
import type { ValueTarget } from "./documentActions";
import { isChangedSince } from "./documentEdit";
import { newFieldProblem, renameProblem, sameValue, textForEdit, type EditType } from "./edit";
import { ChipValue } from "./FilterBar";
import { draftFromValue, isArrayDraft, newEntry } from "./composite";
import { parseDraft, TypedValueFields, type TypedDraft } from "./TypedValueFields";

// A save refused because the value changed elsewhere since it was read: what it holds now, or
// undefined when it is gone (the field removed or the document deleted).
interface Conflict {
  now: EJson | undefined;
}

// Shared by the editors: runs a save, keeps the popover open and shows the reason if it fails. With
// `loadCurrent`, a save refused over a change made elsewhere shows what the value is now instead.
function useSaving(loadCurrent?: () => Promise<EJson | undefined>) {
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);

  const run = async (action: () => Promise<void>) => {
    if (saving) return;

    setSaving(true);
    setSaveError(null);
    setConflict(null);

    try {
      await action();
    } catch (error) {
      const message = errorMessage(error, "Failed to save");

      if (loadCurrent && isChangedSince(message)) {
        try {
          setConflict({ now: await loadCurrent() });
        } catch {
          setSaveError(message);
        }
      } else {
        setSaveError(message);
      }
    }

    // Also after a save that did nothing, e.g. one declined at a production confirmation; after a real
    // one the editor is gone already.
    setSaving(false);
  };

  const clearError = () => {
    setSaveError(null);
    setConflict(null);
  };

  return { saving, saveError, conflict, clearError, run };
}

interface ConflictNoticeProps {
  conflict: Conflict;
  // Absent where there is nothing left to overwrite.
  onOverwrite?: () => void;
  overwriteLabel: string;
  onDiscard: () => void;
}

// What changed elsewhere, with the choice to keep it or to write over it.
function ConflictNotice({ conflict, onOverwrite, overwriteLabel, onDiscard }: ConflictNoticeProps) {
  return (
    <div role="alert" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs">
      <p className="flex items-start gap-1.5">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
        {conflict.now === undefined ? (
          <span>It was removed elsewhere, or the document was deleted, since you opened it.</span>
        ) : (
          <span className="min-w-0">
            It was changed elsewhere since you opened it. It now holds{" "}
            <span className="font-mono">
              <ChipValue value={conflict.now} />
            </span>
          </span>
        )}
      </p>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" className="h-7 text-xs" onClick={onDiscard}>
          {conflict.now === undefined ? "Close" : "Keep theirs"}
        </Button>
        {onOverwrite && conflict.now !== undefined && (
          <Button className="h-7 text-xs" onClick={onOverwrite}>
            {overwriteLabel}
          </Button>
        )}
      </div>
    </div>
  );
}

// The type as the type select names it.
const typeLabel = (draft: TypedDraft) =>
  draft.type !== "JSON" ? draft.type : isArrayDraft(draft) ? "Array" : "Object";

interface ValueEditorProps {
  target: ValueTarget;
  initialType: EditType;
  // Opens an object or an array with a new empty row at the end, to add a field or an item to it.
  append?: boolean;
  onClose: () => void;
  // Saves over `expected` (the value as it was read, unless told otherwise); rejects with the reason
  // when the value could not be saved.
  onSave: (value: EJson, expected: EJson) => Promise<void>;
  // The value as it is now, read again after a save refused over a change made elsewhere.
  loadCurrent?: () => Promise<EJson | undefined>;
}

// Mount with a fresh `key` per target: the form state is initialised from the value being edited.
export function ValueEditor({ target, initialType, append, onClose, onSave, loadCurrent }: ValueEditorProps) {
  const [opening] = useState<TypedDraft>(() =>
    initialType === "JSON"
      ? draftFromValue(target.value)
      : { type: initialType, text: textForEdit(target.value, initialType) },
  );
  const [draft, setDraft] = useState<TypedDraft>(() =>
    append && opening.composite
      ? { ...opening, composite: { ...opening.composite, entries: [...opening.composite.entries, newEntry()] } }
      : opening,
  );
  // What the editor reads the value as before any change: built back from fields, it may be written
  // differently (a relaxed number as a Double), and that alone is no change to save.
  const [initial] = useState(() => parseDraft(opening));
  const [initialLabel] = useState(() => typeLabel(draft));
  // Fixed when editing starts, so the control doesn't change shape while typing.
  const [multiline] = useState(() => initialType === "String" && draft.text.includes("\n"));
  const { saving, saveError, conflict, clearError, run } = useSaving(loadCurrent);

  const composite = draft.type === "JSON";
  const parsed = parseDraft(draft);
  const changed =
    parsed.ok && !sameValue(parsed.value, target.value) && !(initial.ok && sameValue(parsed.value, initial.value));

  const save = () => {
    if (parsed.ok && changed) void run(() => onSave(parsed.value, target.value));
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    save();
  };

  return (
    <Popover open onOpenChange={(open) => !open && !saving && onClose()}>
      <PopoverAnchor virtualRef={{ current: target.element }} />
      <PopoverContent className={composite ? "max-h-[80vh] w-[640px] overflow-y-auto" : "w-[420px]"}>
        <form onSubmit={handleSubmit} className="space-y-2 p-3">
          <p className="truncate font-mono text-xs text-subtle">{target.location}</p>

          <TypedValueFields
            autoFocus
            draft={draft}
            multiline={multiline}
            onCommit={save}
            onChange={(next) => {
              setDraft(next);
              clearError();
            }}
          />

          {conflict && (
            <ConflictNotice
              conflict={conflict}
              overwriteLabel="Save mine anyway"
              onOverwrite={
                parsed.ok && conflict.now !== undefined
                  ? () => {
                      const now = conflict.now as EJson;
                      void run(() => onSave(parsed.value, now));
                    }
                  : undefined
              }
              onDiscard={onClose}
            />
          )}

          <div className="flex min-h-5 items-center gap-1.5 font-mono text-xs" role="status">
            {saveError ? (
              <span className="font-sans break-words text-danger">{saveError}</span>
            ) : !parsed.ok ? (
              <span className="font-sans text-danger">{parsed.error}</span>
            ) : changed ? (
              <>
                <span className="min-w-0 truncate opacity-70">
                  <ChipValue value={target.value} />
                </span>
                <ArrowRight className="size-3.5 shrink-0 text-subtle" />
                <span className="min-w-0 truncate">
                  <ChipValue value={parsed.value} />
                </span>
                {typeLabel(draft) !== initialLabel && (
                  <span className="shrink-0 font-sans text-xs text-subtle">
                    {initialLabel} to {typeLabel(draft)}
                  </span>
                )}
              </>
            ) : (
              <span className="font-sans text-subtle">No changes</span>
            )}
          </div>

          <div className="flex items-center justify-end gap-2">
            {(multiline || (composite && !draft.composite)) && (
              <span className="mr-auto text-xs text-subtle">Ctrl Enter to save</span>
            )}
            <Button variant="ghost" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!changed || saving || conflict !== null}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

interface FieldAdderProps {
  // Element to anchor the editor to.
  element: HTMLElement;
  document: { [key: string]: EJson };
  onClose: () => void;
  // Rejects with the reason when the field could not be added.
  onSave: (path: string, value: EJson) => Promise<void>;
}

export function FieldAdder({ element, document, onClose, onSave }: FieldAdderProps) {
  const [path, setPath] = useState("");
  const [draft, setDraft] = useState<TypedDraft>({ type: "String", text: "" });
  const { saving, saveError, clearError, run } = useSaving();

  const name = path.trim();
  const problem = newFieldProblem(document, name);
  const parsed = parseDraft(draft);
  const ready = problem === null && parsed.ok;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (problem === null && parsed.ok) void run(() => onSave(name, parsed.value));
  };

  // Don't complain about a name the user hasn't started typing yet.
  const hint = saveError ?? (name === "" ? null : problem) ?? (parsed.ok ? null : parsed.error);

  return (
    <Popover open onOpenChange={(open) => !open && !saving && onClose()}>
      <PopoverAnchor virtualRef={{ current: element }} />
      <PopoverContent className={draft.type === "JSON" ? "max-h-[80vh] w-[640px] overflow-y-auto" : "w-[420px]"}>
        <form onSubmit={handleSubmit} className="space-y-2 p-3">
          <Input
            autoFocus
            aria-label="Field name"
            value={path}
            onChange={(event) => {
              setPath(event.target.value);
              clearError();
            }}
            placeholder="Field name, e.g. coupon or customer.email"
            spellCheck={false}
            className="font-mono text-xs"
          />

          <TypedValueFields
            draft={draft}
            onChange={(next) => {
              setDraft(next);
              clearError();
            }}
          />

          <p className="min-h-5 text-xs break-words text-danger" role="status">
            {hint}
          </p>

          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!ready || saving}>
              {saving ? "Adding…" : "Add field"}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

// Where a rename applies: this document, the documents of the current filter, or the whole collection.
export type RenameScope = "document" | "filter" | "all";

interface FieldRenamerProps {
  target: ValueTarget;
  document: { [key: string]: EJson };
  onClose: () => void;
  // Renames the field in this document, provided it still holds `expected`; rejects with the reason
  // when it could not.
  onSave: (name: string, expected: EJson) => Promise<void>;
  // The field's value as it is now, read again after a rename refused over a change made elsewhere.
  loadCurrent?: () => Promise<EJson | undefined>;
  // Renaming in many documents; absent where it isn't offered.
  many?: {
    // Whether a filter is applied, which makes "the documents of the filter" a choice of its own.
    filtered: boolean;
    // How many documents of a scope have the field.
    count: (scope: Exclude<RenameScope, "document">) => Promise<number>;
    // Rejects with the reason when the documents could not be changed.
    apply: (scope: Exclude<RenameScope, "document">, name: string, count: number) => Promise<void>;
  };
}

export function FieldRenamer({ target, document, onClose, onSave, loadCurrent, many }: FieldRenamerProps) {
  const current = target.location.slice(target.location.lastIndexOf(".") + 1);
  const [name, setName] = useState(current);
  const [scope, setScope] = useState<RenameScope>("document");
  // How many documents of the chosen scope have the field; null while counting.
  const [count, setCount] = useState<number | null>(null);
  const { saving, saveError, conflict, clearError, run } = useSaving(loadCurrent);

  const trimmed = name.trim();
  const problem = renameProblem(document, target.location, trimmed);
  // In other documents the new name may be free; only the name itself is checked then.
  const ready =
    scope === "document" ? problem === null : problem === null || problem.startsWith("There is already a field");

  useEffect(() => {
    if (scope === "document" || !many) return;

    let cancelled = false;
    setCount(null);
    many
      .count(scope)
      .then((counted) => !cancelled && setCount(counted))
      .catch(() => !cancelled && setCount(0));

    return () => {
      cancelled = true;
    };
    // `many` is rebuilt by every render of the parent; the scope says when to count again.
  }, [scope]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;

    if (scope === "document") void run(() => onSave(trimmed, target.value));
    else if (many && count) void run(() => many.apply(scope, trimmed, count));
  };

  // Nothing to complain about before the name is changed.
  const hint = saveError ?? (trimmed === current || (scope !== "document" && ready) ? null : problem);
  const scopes: { scope: RenameScope; label: string }[] = [
    { scope: "document", label: "This document" },
    ...(many?.filtered ? [{ scope: "filter" as const, label: "Documents of the current filter" }] : []),
    ...(many ? [{ scope: "all" as const, label: "All documents of the collection" }] : []),
  ];

  return (
    <Popover open onOpenChange={(open) => !open && !saving && onClose()}>
      <PopoverAnchor virtualRef={{ current: target.element }} />
      <PopoverContent className="w-[380px]">
        <form onSubmit={handleSubmit} className="space-y-2 p-3">
          <p className="truncate font-mono text-xs text-subtle">Rename {target.field}</p>
          <Input
            autoFocus
            aria-label="New name"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              clearError();
            }}
            onFocus={(event) => event.target.select()}
            spellCheck={false}
            className="font-mono text-xs"
          />

          {scopes.length > 1 && (
            <div role="radiogroup" aria-label="Where" className="space-y-0.5">
              {scopes.map((option) => (
                <label
                  key={option.scope}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-hover",
                    scope === option.scope && "text-fg",
                  )}
                >
                  <input
                    type="radio"
                    name="rename-scope"
                    checked={scope === option.scope}
                    onChange={() => {
                      setScope(option.scope);
                      clearError();
                    }}
                    className="accent-[var(--accent)]"
                  />
                  <span className="flex-1">{option.label}</span>
                  {scope === option.scope && option.scope !== "document" && (
                    <span className="text-subtle">{count === null ? "counting…" : `${count} with this field`}</span>
                  )}
                </label>
              ))}
            </div>
          )}

          {conflict && (
            <ConflictNotice
              conflict={conflict}
              overwriteLabel="Rename anyway"
              onOverwrite={
                conflict.now !== undefined
                  ? () => {
                      const now = conflict.now as EJson;
                      void run(() => onSave(trimmed, now));
                    }
                  : undefined
              }
              onDiscard={onClose}
            />
          )}

          <p className="min-h-5 text-xs break-words text-danger" role="status">
            {hint}
          </p>
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!ready || saving || conflict !== null || (scope !== "document" && !count)}
            >
              {saving ? "Renaming…" : scope === "document" || !count ? "Rename" : `Rename in ${count} documents`}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
