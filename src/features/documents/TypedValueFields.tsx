import { Plus, Undo2, X } from "lucide-react";
import { createContext, useContext, useState, type KeyboardEvent } from "react";
import { IconButton } from "../../components/ui/button";
import { Input, Textarea } from "../../components/ui/field";
import { cn } from "../../lib/cn";
import { classify, summarize } from "../../lib/ejson";
import type { EJson } from "../../services/mongoApiService";
import {
  compositeToText,
  entryStatus,
  insertAfter,
  isArrayDraft,
  newComposite,
  newEntry,
  removedEntries,
  restoreEntry,
  revertEntry,
  textToComposite,
  type CompositeDraft,
  type EntryStatus,
  type TypedDraft,
} from "./composite";
import { EDIT_TYPES, type EditType } from "./edit";

export { parseDraft, type TypedDraft } from "./composite";

const selectClass =
  "h-8 rounded-md border bg-app px-2 text-[13px] text-fg focus-visible:border-accent focus-visible:outline-none";

const linkClass = "text-xs text-accent hover:underline disabled:text-subtle disabled:no-underline";

// What the type select offers: the BSON types, with an object and an array told apart. "Kept" stands
// for a value of a type that can't be edited, shown until another type is chosen.
type TypeChoice = Exclude<EditType, "JSON"> | "Object" | "Array" | "Kept";

const TYPE_CHOICES: TypeChoice[] = [...EDIT_TYPES.filter((type) => type !== "JSON"), "Object", "Array"] as TypeChoice[];

const choiceOf = (draft: TypedDraft): TypeChoice =>
  draft.kept !== undefined ? "Kept" : draft.type !== "JSON" ? draft.type : isArrayDraft(draft) ? "Array" : "Object";

const keptType = (value: EJson) => {
  const classified = classify(value);
  return classified.kind === "scalar" ? classified.type : "Value";
};

// A short text for a value, as the document list shows it.
export function valueSummary(value: EJson): string {
  const classified = classify(value);
  return classified.kind === "scalar" ? classified.text : summarize(classified);
}

interface TypedValueFieldsProps {
  draft: TypedDraft;
  onChange: (draft: TypedDraft) => void;
  // Multi-line text keeps Enter for new lines and commits with Ctrl+Enter instead.
  multiline?: boolean;
  onCommit?: () => void;
  autoFocus?: boolean;
}

// A value input that adapts to the chosen BSON type, next to the type selector. Objects and arrays are
// built field by field, or written as JSON by whoever prefers it.
export function TypedValueFields({ draft, onChange, multiline, onCommit, autoFocus }: TypedValueFieldsProps) {
  const { type, text } = draft;
  const setText = (next: string) => onChange({ type, text: next });
  const [switchError, setSwitchError] = useState<string | null>(null);

  const changeType = (next: TypeChoice) => {
    setSwitchError(null);

    if (next === "Kept") return;
    if (next === "Object" || next === "Array") {
      onChange(newComposite(next === "Array" ? "array" : "object"));
      return;
    }

    // Text typed for one type rarely fits these; start them clean.
    const reset = next === "Boolean" || next === "Date" || next === "Null" || type === "JSON";
    onChange({ type: next, text: next === "Boolean" ? "true" : reset ? "" : text });
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      onCommit?.();
    }
  };

  const typeSelect = (
    <select
      aria-label="Type"
      // Narrower where the rows have little room, such as an object inside an object in the details panel.
      className={`${selectClass} w-28 shrink-0 @max-md:w-24 @max-sm:w-20`}
      value={choiceOf(draft)}
      onChange={(event) => changeType(event.target.value as TypeChoice)}
    >
      {draft.kept !== undefined && <option value="Kept">{keptType(draft.kept)}</option>}
      {TYPE_CHOICES.map((option) => (
        <option key={option} value={option}>
          {option}
        </option>
      ))}
    </select>
  );

  if (type === "JSON" && draft.composite) {
    const asText = compositeToText(draft);
    const count = draft.composite.entries.length;
    const noun = draft.composite.kind === "array" ? "item" : "field";

    return (
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="flex-1 text-xs text-muted">
            {count === 0 ? `Empty ${choiceOf(draft).toLowerCase()}` : `${count} ${noun}${count === 1 ? "" : "s"}`}
          </span>
          <button
            type="button"
            className={linkClass}
            disabled={asText === null}
            title={asText === null ? "Complete the fields first" : undefined}
            onClick={() => asText && onChange(asText)}
          >
            Edit as JSON
          </button>
          {typeSelect}
        </div>
        <CompositeFields
          composite={draft.composite}
          autoFocus={autoFocus}
          onChange={(composite) => onChange({ type, text: "", composite })}
        />
      </div>
    );
  }

  const renderControl = () => {
    if (draft.kept !== undefined) {
      return (
        <p
          className="flex h-8 min-w-0 flex-1 items-center truncate rounded-md border border-dashed px-2.5 font-mono text-xs text-muted"
          title="This type can't be edited here; it is saved as it is unless you choose another type"
        >
          {valueSummary(draft.kept)}
        </p>
      );
    }

    switch (type) {
      case "Null":
        return <p className="flex h-8 flex-1 items-center text-xs text-muted">The value will be null.</p>;
      case "Boolean":
        return (
          <select
            aria-label="Value"
            autoFocus={autoFocus}
            className={`${selectClass} min-w-0 flex-1`}
            value={text}
            onChange={(event) => setText(event.target.value)}
          >
            {/* Only a new document's form leaves a boolean unset: it is then left out. */}
            {text === "" && (
              <option value="" disabled>
                Choose…
              </option>
            )}
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
        );
      case "Date":
        return (
          <Input
            aria-label="Value"
            autoFocus={autoFocus}
            type="datetime-local"
            step="0.001"
            value={text}
            onChange={(event) => setText(event.target.value)}
            className="min-w-0 flex-1"
          />
        );
      case "JSON":
        return (
          <div className="min-w-0 flex-1">
            <Textarea
              aria-label="Value"
              autoFocus={autoFocus}
              rows={10}
              placeholder={isArrayDraft(draft) ? "[ 1, 2, 3 ]" : '{ "field": "value" }'}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setSwitchError(null);
              }}
              onKeyDown={handleTextareaKeyDown}
              spellCheck={false}
              className="font-mono text-xs"
            />
            <div className="flex items-start gap-2">
              <span className="flex-1 text-xs text-danger">{switchError}</span>
              <button
                type="button"
                className={linkClass}
                onClick={() => {
                  const result = textToComposite(draft);
                  if (result.ok) onChange(result.draft);
                  else setSwitchError(result.error);
                }}
              >
                Edit as fields
              </button>
            </div>
          </div>
        );
      default:
        return multiline || (type === "String" && text.includes("\n")) ? (
          <Textarea
            aria-label="Value"
            autoFocus={autoFocus}
            rows={5}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={handleTextareaKeyDown}
            spellCheck={false}
            className="min-w-0 flex-1 font-mono text-xs"
          />
        ) : (
          <Input
            aria-label="Value"
            autoFocus={autoFocus}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onFocus={autoFocus ? (event) => event.target.select() : undefined}
            spellCheck={false}
            className="min-w-0 flex-1 font-mono text-xs"
          />
        );
    }
  };

  return (
    <div className="flex min-w-0 flex-1 items-start gap-2">
      {renderControl()}
      {typeSelect}
    </div>
  );
}

// The row to focus when the fields open, at whatever depth it is: a field just inserted from a menu.
export const FocusRowContext = createContext<number | null>(null);

const STATUS_CLASS: Record<EntryStatus, string> = {
  same: "",
  changed: "bg-warning/10 ring-1 ring-warning/30",
  added: "bg-accent/10 ring-1 ring-accent/30",
};

interface CompositeFieldsProps {
  composite: CompositeDraft;
  onChange: (composite: CompositeDraft) => void;
  autoFocus?: boolean;
  // Without the line on the left, for the fields of a whole document.
  bare?: boolean;
}

// The rows of an object (name and value) or of an array (position and value). Where the object or array
// already existed, changed rows are marked and can be reverted, and removed ones can be brought back.
export function CompositeFields({ composite, onChange, autoFocus, bare }: CompositeFieldsProps) {
  const { kind, entries } = composite;
  const isArray = kind === "array";
  // The row just added takes the focus; on opening, when asked to, an empty last row waiting to be
  // filled in, or else the first one.
  const requested = useContext(FocusRowContext);
  const [focusId, setFocusId] = useState<number | null>(() => {
    if (requested !== null && entries.some((entry) => entry.id === requested)) return requested;
    if (!autoFocus) return null;
    const last = entries[entries.length - 1];
    return last && last.name === "" && last.draft.type === "String" && last.draft.text === ""
      ? last.id
      : (entries[0]?.id ?? null);
  });
  const noun = isArray ? "item" : "field";

  const update = (id: number, change: Partial<{ name: string; draft: TypedDraft }>) =>
    onChange({ ...composite, entries: entries.map((entry) => (entry.id === id ? { ...entry, ...change } : entry)) });

  const add = () => {
    const entry = newEntry();
    setFocusId(entry.id);
    onChange({ ...composite, entries: [...entries, entry] });
  };

  const addAfter = (id: number) => {
    const result = insertAfter(composite, id);
    setFocusId(result.id);
    onChange(result.composite);
  };

  return (
    <div className={cn("@container space-y-1", !bare && "border-l-2 pl-2.5")}>
      {entries.map((entry, index) => {
        const status = entryStatus(composite, entry);
        const renamedFrom =
          status === "changed" && !isArray && entry.origin !== undefined && entry.origin !== entry.name.trim()
            ? entry.origin
            : null;

        return (
          <div
            key={entry.id}
            className={cn("group/row flex items-start gap-1.5 rounded-md p-0.5", STATUS_CLASS[status])}
          >
            {isArray ? (
              <span className="flex h-8 w-6 shrink-0 items-center justify-end font-mono text-xs text-subtle">
                {index}
              </span>
            ) : (
              <div className="w-32 shrink-0 @max-md:w-24 @max-sm:w-20">
                <Input
                  aria-label="Field name"
                  autoFocus={entry.id === focusId}
                  value={entry.name}
                  onChange={(event) => update(entry.id, { name: event.target.value })}
                  placeholder="name"
                  spellCheck={false}
                  className="font-mono text-xs"
                />
                {renamedFrom && (
                  <p className="truncate px-1 pt-0.5 font-mono text-xs text-subtle" title={`Was ${renamedFrom}`}>
                    was {renamedFrom}
                  </p>
                )}
              </div>
            )}
            <TypedValueFields
              draft={entry.draft}
              autoFocus={isArray && entry.id === focusId}
              onChange={(draft) => update(entry.id, { draft })}
            />
            <div className="mt-1 flex shrink-0 items-center">
              <IconButton
                label={`Add a ${noun} after this one`}
                className="opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"
                onClick={() => addAfter(entry.id)}
              >
                <Plus />
              </IconButton>
              {status === "changed" ? (
                <IconButton
                  label="Undo the changes to this row"
                  onClick={() => onChange(revertEntry(composite, entry.id))}
                >
                  <Undo2 />
                </IconButton>
              ) : (
                <IconButton
                  label={`Remove this ${noun}`}
                  onClick={() => onChange({ ...composite, entries: entries.filter((other) => other.id !== entry.id) })}
                >
                  <X />
                </IconButton>
              )}
            </div>
          </div>
        );
      })}
      {removedEntries(composite).map(({ origin, value }) => (
        <div
          key={`removed:${origin}`}
          className="flex items-center gap-1.5 rounded-md bg-danger/10 p-0.5 ring-1 ring-danger/30"
        >
          <span className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2 font-mono text-xs text-muted line-through">
            <span className="shrink-0">{isArray ? `item ${origin}` : origin}</span>
            <span className="truncate">{valueSummary(value)}</span>
          </span>
          <span className="shrink-0 text-xs text-danger">Removed</span>
          <IconButton label={`Bring this ${noun} back`} onClick={() => onChange(restoreEntry(composite, origin))}>
            <Undo2 />
          </IconButton>
        </div>
      ))}
      <button
        type="button"
        onClick={add}
        className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted hover:bg-hover hover:text-fg [&_svg]:size-3.5"
      >
        <Plus />
        {isArray ? "Add item" : "Add field"}
      </button>
    </div>
  );
}
