import { BarChartHorizontal, CircleCheck, Filter, LoaderCircle, Plus, TriangleAlert, X } from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input } from "../../components/ui/field";
import { cn } from "../../lib/cn";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type Duplicates, type QualityReport } from "../../services/mongoApiService";
import type { Condition } from "../documents/filter";
import { ChipValue } from "../documents/FilterBar";
import { share, typeLabel } from "../distribution/distribution";
import { conditionsFor, fieldsToCheck, findingsOf, hasFindings } from "./quality";

const MAX_FIELDS = 200;
const SHOWN_GROUPS = 50;

type Loaded<T> = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; result: T };

type Tab = "fields" | "duplicates";

interface DataQualityDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  // The filter applied on screen, in Extended JSON; empty for the whole collection.
  filter: string;
  // Paths of the fields known for the collection, those reached through arrays left out.
  fields: string[];
  // Adds conditions to the filter on screen.
  onFilter: (conditions: Omit<Condition, "id">[]) => void;
  onDistribution: (field: string) => void;
  onClose: () => void;
}

// Looks over the documents of the current filter for what tends to go wrong: fields missing, null or empty,
// fields holding values of different types, and values repeated where they should be unique.
export function DataQualityDialog(props: DataQualityDialogProps) {
  const [tab, setTab] = useState<Tab>("fields");
  const scope = props.filter ? "matching the filter" : `in ${props.collection}`;

  const tabButton = (value: Tab, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === value}
      onClick={() => setTab(value)}
      className={cn(
        "-mb-px border-b-2 px-3 py-1.5",
        tab === value ? "border-accent text-fg" : "border-transparent text-muted hover:text-fg",
      )}
    >
      {label}
    </button>
  );

  return (
    <Dialog
      open
      onClose={props.onClose}
      wide
      title="Data quality"
      description={`Checks the documents ${scope} for missing, empty and mixed values, and for repeated ones.`}
    >
      <div className="flex border-b px-5 text-xs" role="tablist">
        {tabButton("fields", "Fields")}
        {tabButton("duplicates", "Repeated values")}
      </div>
      {/* Both stay mounted, so switching back doesn't count again. */}
      <div hidden={tab !== "fields"}>
        <FieldsTab {...props} scope={scope} />
      </div>
      <div hidden={tab !== "duplicates"}>
        <DuplicatesTab {...props} scope={scope} />
      </div>
    </Dialog>
  );
}

function Count({
  count,
  total,
  onFilter,
  hint,
}: {
  count: number;
  total: number;
  onFilter?: () => void;
  hint: string;
}) {
  if (count === 0) return <span className="text-subtle">–</span>;

  const text = (
    <>
      {count.toLocaleString(LOCALE)} <span className="text-subtle">{share(count, total)}</span>
    </>
  );

  return onFilter ? (
    <button type="button" title={hint} onClick={onFilter} className="rounded px-1 text-warning hover:bg-hover">
      {text}
    </button>
  ) : (
    <span className="px-1 text-warning">{text}</span>
  );
}

function FieldsTab({
  connectionId,
  database,
  collection,
  filter,
  fields,
  onFilter,
  onDistribution,
  onClose,
  scope,
}: DataQualityDialogProps & { scope: string }) {
  const [loaded, setLoaded] = useState<Loaded<QualityReport>>({ status: "loading" });
  const [onlyFindings, setOnlyFindings] = useState(true);
  const { fields: checked, left } = fieldsToCheck(fields, MAX_FIELDS);
  const key = checked.join("\n");

  useEffect(() => {
    if (key === "") {
      setLoaded({ status: "ready", result: { total: 0, fields: [], scanned: null } });
      return;
    }

    let cancelled = false;
    setLoaded({ status: "loading" });

    mongoApiService
      .fieldQuality(connectionId, database, collection, filter, key.split("\n"))
      .then((result) => !cancelled && setLoaded({ status: "ready", result }))
      .catch(
        (cause) =>
          !cancelled && setLoaded({ status: "error", message: errorMessage(cause, "Failed to check the fields") }),
      );

    return () => {
      cancelled = true;
    };
  }, [connectionId, database, collection, filter, key]);

  const filterBy = (conditions: Omit<Condition, "id">[]) => () => {
    onFilter(conditions);
    onClose();
  };

  if (loaded.status === "loading") {
    return (
      <p className="flex items-center gap-1.5 px-5 py-4 text-xs text-muted" role="status">
        <LoaderCircle className="size-3.5 animate-spin" />
        Checking {checked.length} fields…
      </p>
    );
  }

  if (loaded.status === "error") return <p className="px-5 py-4 text-xs break-words text-danger">{loaded.message}</p>;

  const { total, scanned } = loaded.result;
  const rows = loaded.result.fields.map((field) => ({
    field: field.field,
    report: field,
    findings: findingsOf(field),
  }));
  const withFindings = rows.filter((row) => hasFindings(row.findings));
  const shown = onlyFindings ? withFindings : rows;

  if (total === 0) return <p className="px-5 py-4 text-xs text-muted">No documents {scope}.</p>;

  return (
    <div className="space-y-3 px-5 py-4 text-xs">
      <div className="flex items-center gap-3">
        <p className="flex-1 text-muted" role="status">
          {scanned !== null
            ? `Looked at the first ${scanned.toLocaleString(LOCALE)} documents ${scope}, as all of them took too long. `
            : `${total.toLocaleString(LOCALE)} ${total === 1 ? "document" : "documents"} ${scope}. `}
          {withFindings.length === 0
            ? `Nothing to report in ${rows.length} ${rows.length === 1 ? "field" : "fields"}.`
            : `${withFindings.length} of ${rows.length} fields have something to look at.`}
        </p>
        <label className="flex shrink-0 cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={onlyFindings}
            onChange={(event) => setOnlyFindings(event.target.checked)}
            className="accent-[var(--accent)]"
          />
          Only fields with findings
        </label>
      </div>

      {shown.length > 0 && (
        <div className="max-h-[55vh] overflow-auto rounded-md border">
          <table className="w-full border-collapse">
            <thead className="sticky top-0 bg-panel text-left text-muted">
              <tr>
                <th className="border-b px-3 py-1.5 font-medium">Field</th>
                <th className="border-b px-2 py-1.5 text-right font-medium">Missing</th>
                <th className="border-b px-2 py-1.5 text-right font-medium">Null</th>
                <th className="border-b px-2 py-1.5 text-right font-medium" title="Empty text, array or object">
                  Empty
                </th>
                <th className="border-b px-3 py-1.5 font-medium">Types</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(({ field, report, findings }) => (
                <tr key={field} className="align-top">
                  <td className="max-w-56 border-b px-3 py-1.5">
                    <button
                      type="button"
                      title="See the distribution of its values"
                      onClick={() => {
                        onClose();
                        onDistribution(field);
                      }}
                      className="group flex max-w-full items-center gap-1 text-left font-mono hover:text-accent"
                    >
                      <span className="truncate">{field}</span>
                      <BarChartHorizontal className="size-3 shrink-0 opacity-0 group-hover:opacity-100" />
                    </button>
                  </td>
                  <td className="border-b px-1 py-1 text-right whitespace-nowrap tabular-nums">
                    <Count
                      count={findings.missing}
                      total={total}
                      hint={`Show the documents without ${field}`}
                      onFilter={filterBy([{ field, operator: "notExists", value: null }])}
                    />
                  </td>
                  <td className="border-b px-1 py-1 text-right whitespace-nowrap tabular-nums">
                    <Count
                      count={findings.null}
                      total={total}
                      hint={`Show the documents where ${field} is null or absent`}
                      onFilter={filterBy([{ field, operator: "eq", value: null }])}
                    />
                  </td>
                  <td className="border-b px-1 py-1 text-right whitespace-nowrap tabular-nums">
                    <Count count={findings.empty} total={total} hint="" />
                  </td>
                  <td className="border-b px-3 py-1.5">
                    <span className={cn("flex flex-wrap gap-x-2", findings.mixed.length > 0 && "text-warning")}>
                      {findings.mixed.length > 0 && (
                        <TriangleAlert className="mt-px size-3.5 shrink-0" aria-label="Mixed types" />
                      )}
                      {report.types
                        .filter((entry) => entry.typeName !== "missing" && entry.typeName !== "null")
                        .map((entry) => (
                          <span key={entry.typeName} className="whitespace-nowrap">
                            {typeLabel(entry.typeName)} <span className="text-subtle">{share(entry.count, total)}</span>
                          </span>
                        ))}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="text-subtle">
        Fields come from the documents seen so far; those inside arrays of objects are left out.
        {left > 0 && ` ${left} more fields were not checked.`} Click a count to filter by it, or a field for its values.
      </p>
    </div>
  );
}

function DuplicatesTab({
  connectionId,
  database,
  collection,
  filter,
  fields,
  onFilter,
  onClose,
  scope,
}: DataQualityDialogProps & { scope: string }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [loaded, setLoaded] = useState<Loaded<Duplicates> | null>(null);
  const [checkedFields, setCheckedFields] = useState<string[]>([]);

  const add = (field: string) => {
    const path = field.trim();
    if (path && !chosen.includes(path)) setChosen([...chosen, path]);
    setDraft("");
    setLoaded(null);
  };

  const handleAdd = (event: FormEvent) => {
    event.preventDefault();
    add(draft);
  };

  const handleFind = () => {
    const pending = draft.trim() && !chosen.includes(draft.trim()) ? [...chosen, draft.trim()] : chosen;
    setChosen(pending);
    setDraft("");
    setCheckedFields(pending);
    setLoaded({ status: "loading" });

    mongoApiService
      .findDuplicates(connectionId, database, collection, filter, pending, false, SHOWN_GROUPS)
      .then((result) => setLoaded({ status: "ready", result }))
      .catch((cause) =>
        setLoaded({ status: "error", message: errorMessage(cause, "Failed to look for repeated values") }),
      );
  };

  return (
    <div className="space-y-3 px-5 py-4 text-xs">
      <p className="text-muted">
        Values that several documents share, in one field or in several together. Missing and null count as the same
        value, and each element of an array as a value of its own, as a unique index sees them.
      </p>

      <form onSubmit={handleAdd} className="flex flex-wrap items-center gap-1.5">
        {chosen.map((field) => (
          <span key={field} className="flex h-7 items-center gap-1 rounded border bg-panel pr-1 pl-2 font-mono">
            {field}
            <button
              type="button"
              aria-label={`Remove ${field}`}
              onClick={() => {
                setChosen(chosen.filter((other) => other !== field));
                setLoaded(null);
              }}
              className="rounded p-0.5 text-subtle hover:bg-hover hover:text-fg"
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
        <Input
          aria-label="Field to look for repeated values in"
          list="quality-fields"
          value={draft}
          placeholder={chosen.length === 0 ? "Field, e.g. email" : "Another field"}
          onChange={(event) => setDraft(event.target.value)}
          className="h-7 w-48 font-mono text-xs"
        />
        <datalist id="quality-fields">
          {fields
            .filter((field) => !chosen.includes(field))
            .map((field) => (
              <option key={field} value={field} />
            ))}
        </datalist>
        <Button type="submit" variant="ghost" className="h-7 px-2 text-xs" disabled={!draft.trim()}>
          <Plus className="size-3.5" />
          Add
        </Button>
        <span className="flex-1" />
        <Button
          type="button"
          variant="primary"
          className="h-7 text-xs"
          disabled={(chosen.length === 0 && !draft.trim()) || loaded?.status === "loading"}
          onClick={handleFind}
        >
          Find repeated values
        </Button>
      </form>

      {loaded?.status === "loading" && (
        <p className="flex items-center gap-1.5 text-muted" role="status">
          <LoaderCircle className="size-3.5 animate-spin" />
          Looking for repeated values…
        </p>
      )}
      {loaded?.status === "error" && <p className="break-words text-danger">{loaded.message}</p>}
      {loaded?.status === "ready" && (
        <DuplicateList
          result={loaded.result}
          fields={checkedFields}
          scope={scope}
          onShow={(values) => {
            onFilter(conditionsFor(values));
            onClose();
          }}
        />
      )}
    </div>
  );
}

interface DuplicateListProps {
  result: Duplicates;
  fields: string[];
  scope: string;
  onShow: (values: Duplicates["groups"][number]["values"]) => void;
}

export function DuplicateList({ result, fields, scope, onShow }: DuplicateListProps) {
  const { groups, groupCount, documentCount, scanned } = result;
  const among = scanned !== null ? ` among the first ${scanned.toLocaleString(LOCALE)} documents ${scope}` : ` ${scope}`;
  const named = (children: ReactNode) => <span className="font-mono">{children}</span>;

  if (groupCount === 0) {
    return (
      <p className="flex items-center gap-1.5" role="status">
        <CircleCheck className="size-4 text-accent" />
        <span>
          No repeated values{among}: a unique index on {named(fields.join(", "))} can be built.
        </span>
      </p>
    );
  }

  return (
    <>
      <p className="flex items-start gap-1.5 text-warning" role="status">
        <TriangleAlert className="mt-px size-3.5 shrink-0" />
        <span>
          {groupCount.toLocaleString(LOCALE)} {groupCount === 1 ? "value is" : "values are"} shared by{" "}
          {documentCount.toLocaleString(LOCALE)} documents{among}.
          {groupCount > groups.length && ` The ${groups.length} shared by most documents are listed.`}
        </span>
      </p>
      <ul className="max-h-[45vh] divide-y overflow-auto rounded-md border">
        {groups.map((group) => (
          <li key={JSON.stringify(group.values)} className="flex items-center gap-3 px-3 py-1.5">
            <span className="min-w-0 flex-1 truncate font-mono">
              {Object.entries(group.values).map(([field, value], index) => (
                <span key={field}>
                  {index > 0 && <span className="text-subtle">, </span>}
                  {fields.length > 1 && <span className="font-sans text-muted">{field} </span>}
                  <ChipValue value={value} />
                </span>
              ))}
            </span>
            <span className="shrink-0 text-muted tabular-nums">{group.count.toLocaleString(LOCALE)} documents</span>
            <Button variant="ghost" className="h-6 shrink-0 px-2 text-xs" onClick={() => onShow(group.values)}>
              <Filter className="size-3.5" />
              Show
            </Button>
          </li>
        ))}
      </ul>
    </>
  );
}
