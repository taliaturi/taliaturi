import { Filter, LoaderCircle, RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type EJson, type FieldDistribution } from "../../services/mongoApiService";
import { ChipValue } from "../documents/FilterBar";
import type { FieldInfo, Operator } from "../documents/filter";
import { hasRange, isAbsence, mixedTypes, onlyNumbers, share, typeLabel } from "./distribution";

type Loaded =
  { status: "loading" } | { status: "error"; message: string } | { status: "ready"; result: FieldDistribution };

interface FieldDistributionDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  // The filter applied on screen, in Extended JSON; empty for the whole collection.
  filter: string;
  // Fields known for the collection, offered to choose from.
  fields: FieldInfo[];
  // The field to start with; the user picks one when absent.
  initialField: string | null;
  // Adds a condition to the filter on screen.
  onFilter: (field: string, operator: Operator, value: EJson) => void;
  onClose: () => void;
}

interface RowProps {
  label: ReactNode;
  detail?: ReactNode;
  count: number;
  total: number;
  // Present when the documents of this row can be shown by a filter.
  onFilter?: () => void;
  filterHint?: string;
}

function Row({ label, detail, count, total, onFilter, filterHint }: RowProps) {
  const width = total > 0 ? `${Math.max((count / total) * 100, count > 0 ? 1 : 0)}%` : "0%";
  const content = (
    <>
      <span className="min-w-0">
        <span className="block truncate">{label}</span>
        {detail && <span className="block truncate text-xs text-subtle">{detail}</span>}
      </span>
      <span className="h-1.5 overflow-hidden rounded-full bg-hover">
        <span className="block h-full rounded-full bg-accent" style={{ width }} />
      </span>
      <span className="text-right tabular-nums">{count.toLocaleString(LOCALE)}</span>
      <span className="text-right text-muted tabular-nums">{share(count, total)}</span>
      <span className="flex justify-end text-subtle">
        {onFilter && <Filter className="size-3 opacity-0 group-hover:opacity-100" />}
      </span>
    </>
  );
  const layout =
    "group grid w-full grid-cols-[minmax(0,1fr)_140px_64px_40px_14px] items-center gap-3 px-3 py-1.5 text-left";

  return onFilter ? (
    <li>
      <button type="button" title={filterHint} onClick={onFilter} className={`${layout} hover:bg-hover`}>
        {content}
      </button>
    </li>
  ) : (
    <li className={layout}>{content}</li>
  );
}

// How one field is spread over the documents of the current filter: its types, where it is missing,
// and its most frequent values, each a click away from being added to the filter.
export function FieldDistributionDialog({
  connectionId,
  database,
  collection,
  filter,
  fields,
  initialField,
  onFilter,
  onClose,
}: FieldDistributionDialogProps) {
  const [field, setField] = useState(initialField ?? "");
  const [draft, setDraft] = useState(initialField ?? "");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [reloads, setReloads] = useState(0);
  const known = new Set(fields.map((info) => info.path));

  useEffect(() => {
    if (!field) {
      setLoaded(null);
      return;
    }

    let cancelled = false;
    setLoaded({ status: "loading" });

    mongoApiService
      .fieldDistribution(connectionId, database, collection, filter, field)
      .then((result) => !cancelled && setLoaded({ status: "ready", result }))
      .catch(
        (cause) =>
          !cancelled &&
          setLoaded({ status: "error", message: errorMessage(cause, `Failed to count the values of ${field}`) }),
      );

    return () => {
      cancelled = true;
    };
  }, [connectionId, database, collection, filter, field, reloads]);

  const handleDraft = (value: string) => {
    setDraft(value);
    // Picking a known field from the list counts it at once; a typed path waits for Enter.
    if (known.has(value)) setField(value);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const typed = draft.trim();
    if (typed === field) setReloads((count) => count + 1);
    else setField(typed);
  };

  const filterBy = (operator: Operator, value: EJson) => () => {
    onFilter(field, operator, value);
    onClose();
  };

  const scope = filter ? "matching the filter" : `in ${collection}`;

  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title="Value distribution"
      description={
        filter
          ? "How a field is spread over the documents of the current filter. Click a row to filter by it."
          : "How a field is spread over the documents of the collection. Click a row to filter by it."
      }
    >
      <div className="space-y-4 px-5 py-4 text-xs">
        <form onSubmit={handleSubmit} className="flex items-end gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <Label htmlFor="distribution-field">Field</Label>
            <Input
              id="distribution-field"
              list="distribution-fields"
              value={draft}
              autoFocus={!initialField}
              placeholder="Choose a field, or type its path and press Enter"
              onChange={(event) => handleDraft(event.target.value)}
              className="h-8 font-mono text-xs"
            />
            <datalist id="distribution-fields">
              {fields.map((info) => (
                <option key={info.path} value={info.path} />
              ))}
            </datalist>
          </div>
          <Button type="submit" disabled={!draft.trim() || loaded?.status === "loading"} className="h-8">
            <RefreshCw className="size-3.5" />
            {draft.trim() && draft.trim() === field ? "Count again" : "Count"}
          </Button>
        </form>

        {loaded?.status === "loading" && (
          <p className="flex items-center gap-1.5 text-muted" role="status">
            <LoaderCircle className="size-3.5 animate-spin" />
            Counting the values of {field}…
          </p>
        )}
        {loaded?.status === "error" && <p className="break-words text-danger">{loaded.message}</p>}
        {loaded?.status === "ready" && (
          <Distribution result={loaded.result} field={field} scope={scope} filterBy={filterBy} />
        )}
      </div>
    </Dialog>
  );
}

interface DistributionProps {
  result: FieldDistribution;
  field: string;
  scope: string;
  filterBy: (operator: Operator, value: EJson) => () => void;
}

function Distribution({ result, field, scope, filterBy }: DistributionProps) {
  const { total, types, values, distinct, scanned } = result;
  const mixed = mixedTypes(types);
  const arrays = types.some((entry) => entry.typeName === "array");

  if (total === 0) {
    return <p className="text-muted">No documents {scope}.</p>;
  }

  return (
    <>
      <p className="text-muted" role="status">
        {scanned !== null
          ? `Counted over the first ${scanned.toLocaleString(LOCALE)} documents ${scope}, as all of them took too long.`
          : `${total.toLocaleString(LOCALE)} ${total === 1 ? "document" : "documents"} ${scope}.`}
      </p>

      {mixed.length > 0 &&
        (onlyNumbers(mixed) ? (
          <p className="text-muted">
            Numbers of different types: {mixed.map(typeLabel).join(", ")}. They match each other in filters and sorts.
          </p>
        ) : (
          <p className="flex items-start gap-1.5 text-warning">
            <TriangleAlert className="mt-px size-3.5 shrink-0" />
            <span>
              Mixed types: {mixed.map(typeLabel).join(", ")}. A filter or a sort on {field} treats each type apart, so
              some documents may not match as expected.
            </span>
          </p>
        ))}

      <section className="space-y-1.5">
        <h3 className="font-medium">Presence and types</h3>
        <ul className="divide-y rounded-md border">
          {types.map((entry) => (
            <Row
              key={entry.typeName}
              label={
                <span className={isAbsence(entry.typeName) ? "text-muted italic" : undefined}>
                  {entry.typeName === "missing" ? "Missing: the field is absent" : typeLabel(entry.typeName)}
                </span>
              }
              detail={
                hasRange(entry.typeName) && (
                  <span className="font-mono">
                    <span className="font-sans">from </span>
                    <ChipValue value={entry.min} />
                    <span className="font-sans"> to </span>
                    <ChipValue value={entry.max} />
                  </span>
                )
              }
              count={entry.count}
              total={total}
              onFilter={
                entry.typeName === "missing"
                  ? filterBy("notExists", null)
                  : entry.typeName === "null"
                    ? filterBy("eq", null)
                    : undefined
              }
              filterHint={
                entry.typeName === "missing"
                  ? `Show the documents without ${field}`
                  : `Show the documents where ${field} is null or absent`
              }
            />
          ))}
        </ul>
      </section>

      <section className="space-y-1.5">
        <h3 className="flex items-baseline gap-2 font-medium">
          Most frequent values
          <span className="font-normal text-muted">
            {distinct.toLocaleString(LOCALE)} different {distinct === 1 ? "value" : "values"}
            {distinct > values.length && values.length > 0 && `, the first ${values.length} shown`}
          </span>
        </h3>
        {values.length === 0 ? (
          <p className="text-muted">No document holds a value for {field}.</p>
        ) : (
          <ul className="max-h-72 divide-y overflow-auto rounded-md border">
            {values.map((entry) => (
              <Row
                key={JSON.stringify(entry.value)}
                label={
                  <span className="font-mono">
                    <ChipValue value={entry.value} />
                  </span>
                }
                count={entry.count}
                total={total}
                onFilter={filterBy("eq", entry.value)}
                filterHint={`Show the documents where ${field} is this value`}
              />
            ))}
          </ul>
        )}
        {arrays && (
          <p className="text-subtle">
            In arrays, each element counts as a value of its own, once per document, so the shares can add up to more
            than 100%.
          </p>
        )}
      </section>
    </>
  );
}
