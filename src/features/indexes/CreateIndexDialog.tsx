import { CircleCheck, LoaderCircle, Plus, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label, Textarea } from "../../components/ui/field";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type Duplicates, type IndexKey, type IndexKind, type NewIndex } from "../../services/mongoApiService";
import { ChipValue } from "../documents/FilterBar";
import { mergeSchema } from "../documents/filter";
import { checkableKinds } from "../quality/quality";
import {
  draftDefaultName,
  draftProblem,
  EMPTY_DRAFT,
  KIND_LABEL,
  toNewIndex,
  TTL_UNITS,
  type IndexDraft,
  type TtlUnit,
} from "./indexDraft";

const selectClass =
  "h-8 rounded-md border bg-app px-2 text-[13px] text-fg focus-visible:border-accent focus-visible:outline-none";
const checkboxClass = "size-3.5 accent-[var(--accent)]";
const SAMPLE_SIZE = 50;
// Waits for the user to stop typing before looking for repeated values.
const CHECK_DELAY_MS = 600;
const SHOWN_REPEATS = 3;

type RepeatCheck =
  | { status: "checking"; key: string }
  | { status: "done"; key: string; result: Duplicates }
  | { status: "failed"; key: string; message: string };

interface CreateIndexDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  onClose: () => void;
  // Rejects with the reason when the index could not be created.
  onCreate: (index: NewIndex) => Promise<void>;
  // Keys to start with, e.g. those of an index proposed for a filter.
  initialKeys?: IndexKey[];
}

export function CreateIndexDialog({
  connectionId,
  database,
  collection,
  onClose,
  onCreate,
  initialKeys,
}: CreateIndexDialogProps) {
  const [draft, setDraft] = useState<IndexDraft>(() =>
    initialKeys && initialKeys.length > 0
      ? { ...EMPTY_DRAFT, keys: initialKeys.map((key) => ({ field: key.field, kind: key.kind as IndexKind })) }
      : EMPTY_DRAFT,
  );
  const [fieldNames, setFieldNames] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const suggestionsId = useId();
  const [repeats, setRepeats] = useState<RepeatCheck | null>(null);

  // Field names are suggested from a sample of documents; typing any other name still works.
  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .findDocuments(connectionId, database, collection, { filter: "", sort: "", skip: 0, limit: SAMPLE_SIZE })
      .then((page) => {
        if (!cancelled) setFieldNames(mergeSchema([], page.documents).map((field) => field.path));
      })
      .catch(() => {
        // Suggestions are a convenience; the form works without them.
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId, database, collection]);

  const update = (changes: Partial<IndexDraft>) => {
    setDraft({ ...draft, ...changes });
    setSaveError(null);
  };

  const updateKey = (index: number, changes: Partial<IndexDraft["keys"][number]>) =>
    update({ keys: draft.keys.map((key, position) => (position === index ? { ...key, ...changes } : key)) });

  const problem = draftProblem(draft);
  // Don't complain about an empty form before the user has typed anything.
  const untouched = draft.keys.every((key) => key.field.trim() === "");

  // A unique index can't be built over values already repeated: look for them before the server refuses.
  const index = problem === null ? toNewIndex(draft) : null;
  const repeatKey =
    index && index.unique && checkableKinds(index.keys.map((key) => key.kind))
      ? JSON.stringify([index.keys.map((key) => key.field), index.sparse, index.partialFilter])
      : null;

  useEffect(() => {
    if (!repeatKey) return;

    const [fields, sparse, partialFilter] = JSON.parse(repeatKey) as [string[], boolean, string | null];
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setRepeats({ status: "checking", key: repeatKey });
      mongoApiService
        .findDuplicates(connectionId, database, collection, partialFilter ?? "", fields, sparse, SHOWN_REPEATS)
        .then((result) => !cancelled && setRepeats({ status: "done", key: repeatKey, result }))
        .catch(
          (cause) =>
            !cancelled &&
            setRepeats({ status: "failed", key: repeatKey, message: errorMessage(cause, "Failed to look for repeated values") }),
        );
    }, CHECK_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [connectionId, database, collection, repeatKey]);

  const repeatCheck = repeats && repeats.key === repeatKey ? repeats : null;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (problem || saving) return;

    setSaving(true);
    setSaveError(null);

    try {
      await onCreate(toNewIndex(draft));
    } catch (error) {
      setSaveError(errorMessage(error, "Failed to create the index"));
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => !saving && onClose()}
      title="Create index"
      description={`On ${database}.${collection}. Building it can take a while on a large collection.`}
    >
      <form onSubmit={(event) => void handleSubmit(event)}>
        <div className="max-h-[60vh] space-y-4 overflow-y-auto px-5 py-4">
          <div>
            <Label>Fields</Label>
            <datalist id={suggestionsId}>
              {fieldNames.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
            <div className="space-y-1.5">
              {draft.keys.map((key, index) => (
                <div key={index} className="flex gap-2">
                  <Input
                    aria-label={`Field ${index + 1}`}
                    autoFocus={index === 0}
                    list={suggestionsId}
                    value={key.field}
                    onChange={(event) => updateKey(index, { field: event.target.value })}
                    placeholder="Field name"
                    spellCheck={false}
                    className="min-w-0 flex-1 font-mono text-xs"
                  />
                  <select
                    aria-label={`Type of field ${index + 1}`}
                    className={`${selectClass} w-32 shrink-0`}
                    value={key.kind}
                    onChange={(event) => updateKey(index, { kind: event.target.value as IndexKind })}
                  >
                    {(Object.keys(KIND_LABEL) as IndexKind[]).map((kind) => (
                      <option key={kind} value={kind}>
                        {KIND_LABEL[kind]}
                      </option>
                    ))}
                  </select>
                  <IconButton
                    label={`Remove field ${index + 1}`}
                    className="size-8"
                    disabled={draft.keys.length === 1}
                    onClick={() => update({ keys: draft.keys.filter((_, position) => position !== index) })}
                  >
                    <X />
                  </IconButton>
                </div>
              ))}
            </div>
            <button
              type="button"
              className="mt-2 flex items-center gap-1 text-xs text-muted hover:text-fg"
              onClick={() => update({ keys: [...draft.keys, { field: "", kind: "asc" }] })}
            >
              <Plus className="size-3.5" />
              Add field
            </button>
          </div>

          <div className="space-y-2">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className={checkboxClass}
                checked={draft.unique}
                onChange={(event) => update({ unique: event.target.checked })}
              />
              Unique
              <span className="text-xs text-subtle">no two documents may share the indexed values</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className={checkboxClass}
                checked={draft.sparse}
                onChange={(event) => update({ sparse: event.target.checked })}
              />
              Sparse
              <span className="text-xs text-subtle">skip documents that lack the field</span>
            </label>
            <div className="flex h-8 items-center gap-2">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className={checkboxClass}
                  checked={draft.ttl}
                  onChange={(event) => update({ ttl: event.target.checked })}
                />
                Delete documents automatically
              </label>
              {draft.ttl && (
                <>
                  <span className="text-xs text-subtle">after</span>
                  <Input
                    aria-label="Expiry time"
                    value={draft.ttlAmount}
                    onChange={(event) => update({ ttlAmount: event.target.value })}
                    inputMode="numeric"
                    className="w-16"
                  />
                  <select
                    aria-label="Expiry unit"
                    className={selectClass}
                    value={draft.ttlUnit}
                    onChange={(event) => update({ ttlUnit: event.target.value as TtlUnit })}
                  >
                    {(Object.keys(TTL_UNITS) as TtlUnit[]).map((unit) => (
                      <option key={unit} value={unit}>
                        {unit}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>
          </div>

          <div>
            <Label htmlFor="index-partial-filter">Only index documents matching (optional)</Label>
            <Textarea
              id="index-partial-filter"
              rows={2}
              value={draft.partialFilter}
              onChange={(event) => update({ partialFilter: event.target.value })}
              placeholder='{ "status": "active" }'
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>

          <div>
            <Label htmlFor="index-name">Name (optional)</Label>
            <Input
              id="index-name"
              value={draft.name}
              onChange={(event) => update({ name: event.target.value })}
              placeholder={draftDefaultName(draft) || "Generated from the fields"}
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>

          {repeatKey && <RepeatNotice check={repeatCheck} />}

          <p className="min-h-5 text-xs break-words text-danger" role="status">
            {saveError ?? (untouched ? null : problem)}
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={problem !== null || saving}>
            {saving ? "Creating…" : "Create index"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

// What the check for repeated values found, for a unique index.
function RepeatNotice({ check }: { check: RepeatCheck | null }) {
  if (!check || check.status === "checking") {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted">
        <LoaderCircle className="size-3.5 animate-spin" />
        Checking whether these values repeat…
      </p>
    );
  }

  if (check.status === "failed") return <p className="text-xs break-words text-muted">{check.message}</p>;

  const { groups, groupCount, documentCount, scanned } = check.result;
  const among = scanned !== null ? ` among the first ${scanned.toLocaleString(LOCALE)} documents` : "";

  if (groupCount === 0) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted">
        <CircleCheck className="size-3.5 text-accent" />
        No repeated values{among}: the index can be built.
      </p>
    );
  }

  return (
    <div className="space-y-1.5 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
      <p className="flex items-start gap-1.5 text-warning">
        <TriangleAlert className="mt-px size-3.5 shrink-0" />
        <span>
          {groupCount.toLocaleString(LOCALE)} {groupCount === 1 ? "value is" : "values are"} shared by{" "}
          {documentCount.toLocaleString(LOCALE)} documents{among}, so the server will refuse this unique index.
        </span>
      </p>
      <ul className="space-y-0.5 pl-5">
        {groups.map((group) => (
          <li key={JSON.stringify(group.values)} className="flex gap-2">
            <span className="min-w-0 flex-1 truncate font-mono">
              {Object.entries(group.values).map(([field, value], position) => (
                <span key={field}>
                  {position > 0 && <span className="text-subtle">, </span>}
                  <span className="font-sans text-muted">{field} </span>
                  <ChipValue value={value} />
                </span>
              ))}
            </span>
            <span className="shrink-0 text-muted">{group.count.toLocaleString(LOCALE)} documents</span>
          </li>
        ))}
      </ul>
      <p className="text-muted">
        Change the repeated values first (Quality… in the Documents tab finds them), or index only some documents with a
        partial filter. A missing field counts as null, unless the index is sparse.
      </p>
    </div>
  );
}
