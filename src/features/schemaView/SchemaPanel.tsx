import { BarChartHorizontal, ChevronRight, Filter, LoaderCircle, RefreshCw, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { cn } from "../../lib/cn";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type CollectionSchema, type FieldSchema } from "../../services/mongoApiService";
import { FieldDistributionDialog } from "../distribution/FieldDistributionDialog";
import { share, typeLabel } from "../distribution/distribution";
import { ChipValue } from "../documents/FilterBar";
import type { FilterState } from "../documents/savedFilters";
import { fieldNotes, hasChildren, leafName, presence, visibleFields } from "./schemaFields";

const SAMPLES = [100, 1000, 10_000];

type Loaded =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; schema: CollectionSchema };

interface SchemaPanelProps {
  connectionId: string;
  database: string;
  collection: string;
  // True while the section is shown: the analysis waits for that.
  active: boolean;
  // Shows the documents of the collection matching a filter.
  onShowDocuments: (state: FilterState) => void;
}

function Row({
  field,
  total,
  expandable,
  collapsed,
  onToggle,
  onDistribution,
  onMissing,
}: {
  field: FieldSchema;
  total: number;
  expandable: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onDistribution: () => void;
  onMissing: () => void;
}) {
  const notes = fieldNotes(field, total);
  const values = field.types.reduce((sum, [, count]) => sum + count, 0);
  const width = total > 0 ? `${(field.documents / total) * 100}%` : "0%";
  const ranged = field.min !== null && field.max !== null;

  return (
    <tr className="group border-b align-top last:border-b-0">
      <td className="px-2 py-1.5">
        <div className="flex items-center gap-1" style={{ paddingLeft: `${field.depth * 16}px` }}>
          {expandable ? (
            <button
              type="button"
              aria-label={collapsed ? `Show the fields of ${field.path}` : `Hide the fields of ${field.path}`}
              onClick={onToggle}
              className="rounded p-0.5 text-subtle hover:bg-hover hover:text-fg"
            >
              <ChevronRight className={cn("size-3.5 transition-transform", !collapsed && "rotate-90")} />
            </button>
          ) : (
            <span className="w-4.5 shrink-0" />
          )}
          <span className="font-mono" title={field.path}>
            {leafName(field.path)}
          </span>
        </div>
      </td>
      <td className="w-40 px-2 py-1.5">
        <div className="flex items-center gap-2">
          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-hover">
            <span className="block h-full rounded-full bg-accent" style={{ width }} />
          </span>
          <span className="w-10 text-right text-muted tabular-nums">{presence(field.documents, total)}</span>
        </div>
      </td>
      <td className="px-2 py-1.5">
        <div className="flex flex-wrap gap-x-2 gap-y-0.5">
          {field.types.map(([name, count]) => (
            <span key={name} className="whitespace-nowrap">
              {typeLabel(name)} <span className="text-subtle">{share(count, values)}</span>
            </span>
          ))}
          {field.elementTypes.length > 0 && (
            <span className="whitespace-nowrap text-subtle">
              of {field.elementTypes.map(([name]) => typeLabel(name)).join(", ")}
            </span>
          )}
        </div>
        {notes.map((note) => (
          <p key={note.text} className={cn("flex items-center gap-1", note.warning ? "text-warning" : "text-muted")}>
            {note.warning && <TriangleAlert className="size-3 shrink-0" />}
            {note.text}
          </p>
        ))}
      </td>
      <td className="max-w-80 px-2 py-1.5 font-mono text-muted">
        {ranged ? (
          <span className="block truncate">
            <span className="font-sans">from </span>
            <ChipValue value={field.min!} />
            <span className="font-sans"> to </span>
            <ChipValue value={field.max!} />
          </span>
        ) : (
          <span className="block truncate">
            {field.examples.map((example, index) => (
              <span key={index}>
                {index > 0 && <span className="text-subtle">, </span>}
                <ChipValue value={example} />
              </span>
            ))}
          </span>
        )}
      </td>
      <td className="w-16 px-1 py-1">
        <span className="flex justify-end opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
          {field.documents < total && field.depth === 0 && (
            <IconButton label={`Show the documents without ${field.path}`} onClick={onMissing}>
              <Filter />
            </IconButton>
          )}
          <IconButton label={`Distribution of ${field.path}`} onClick={onDistribution}>
            <BarChartHorizontal />
          </IconButton>
        </span>
      </td>
    </tr>
  );
}

// Every field the documents of a collection hold, from a random sample: how often, with which types.
export function SchemaPanel({ connectionId, database, collection, active, onShowDocuments }: SchemaPanelProps) {
  const [sample, setSample] = useState(1000);
  const [loaded, setLoaded] = useState<Loaded>({ status: "idle" });
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [distributionOf, setDistributionOf] = useState<string | null>(null);

  const analyze = useCallback(
    (size: number) => {
      setLoaded({ status: "loading" });
      mongoApiService
        .analyzeSchema(connectionId, database, collection, "", size)
        .then((schema) => setLoaded({ status: "ready", schema }))
        .catch((cause) =>
          setLoaded({ status: "error", message: errorMessage(cause, "Failed to analyze the documents") }),
        );
    },
    [connectionId, database, collection],
  );

  // Analyzed the first time the section is shown, not before.
  useEffect(() => {
    if (active && loaded.status === "idle") analyze(sample);
  }, [active, loaded.status, analyze, sample]);

  const toggle = (path: string) => {
    const next = new Set(collapsed);
    if (!next.delete(path)) next.add(path);
    setCollapsed(next);
  };

  const schema = loaded.status === "ready" ? loaded.schema : null;
  const showMissing = (field: string) =>
    onShowDocuments({ conditions: [{ field, operator: "notExists", value: null }], match: "all", sort: null });

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex shrink-0 items-center gap-2 border-b bg-panel px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate text-muted" role="status">
          {loaded.status === "loading" && "Reading a sample…"}
          {schema &&
            (schema.sampled
              ? `From a random sample of ${schema.documents.toLocaleString(LOCALE)} documents. Fields found in no document of the sample don't show.`
              : `From all ${schema.documents.toLocaleString(LOCALE)} documents.`)}
          {schema?.truncated && " Only the first 2,000 fields are shown."}
        </span>
        <label className="flex items-center gap-1.5 text-muted">
          Sample
          <select
            className="h-7 rounded-md border bg-app px-1.5 text-xs text-fg"
            value={sample}
            onChange={(event) => {
              const size = Number(event.target.value);
              setSample(size);
              analyze(size);
            }}
          >
            {SAMPLES.map((size) => (
              <option key={size} value={size}>
                {size.toLocaleString(LOCALE)} documents
              </option>
            ))}
          </select>
        </label>
        <Button
          variant="ghost"
          className="h-7 px-2 text-xs"
          disabled={loaded.status === "loading"}
          onClick={() => analyze(sample)}
        >
          {loaded.status === "loading" ? (
            <LoaderCircle className="size-3.5 animate-spin" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
          Analyze again
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {loaded.status === "error" && <p className="p-3 break-words text-danger">{loaded.message}</p>}
        {schema && schema.documents === 0 && <p className="p-3 text-muted">The collection holds no documents.</p>}
        {schema && schema.documents > 0 && (
          <table className="w-full border-collapse">
            <thead className="sticky top-0 bg-panel text-left text-muted">
              <tr>
                <th className="border-b px-2 py-1.5 font-medium">Field</th>
                <th className="border-b px-2 py-1.5 font-medium">In documents</th>
                <th className="border-b px-2 py-1.5 font-medium">Types</th>
                <th className="border-b px-2 py-1.5 font-medium">Values</th>
                <th className="border-b" />
              </tr>
            </thead>
            <tbody>
              {visibleFields(schema.fields, collapsed).map((field) => (
                <Row
                  key={field.path}
                  field={field}
                  total={schema.documents}
                  expandable={hasChildren(schema.fields, field.path)}
                  collapsed={collapsed.has(field.path)}
                  onToggle={() => toggle(field.path)}
                  onDistribution={() => setDistributionOf(field.path)}
                  onMissing={() => showMissing(field.path)}
                />
              ))}
            </tbody>
          </table>
        )}
      </div>

      {distributionOf !== null && schema && (
        <FieldDistributionDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          filter=""
          fields={schema.fields.map((field) => ({ path: field.path, types: field.types.map(([name]) => name) }))}
          initialField={distributionOf}
          onFilter={(field, operator, value) =>
            onShowDocuments({ conditions: [{ field, operator, value }], match: "all", sort: null })
          }
          onClose={() => setDistributionOf(null)}
        />
      )}
    </div>
  );
}
