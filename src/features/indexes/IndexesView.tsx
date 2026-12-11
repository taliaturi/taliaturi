import { ArrowDown, ArrowUp, LoaderCircle, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { IconButton } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { errorMessage, formatBytes, LOCALE } from "../../lib/format";
import {
  mongoApiService,
  ServerError,
  type Duplicate,
  type IndexInfo,
  type IndexKey,
  type NewIndex,
} from "../../services/mongoApiService";
import { DuplicateNotice } from "../documents/DuplicateNotice";
import { SearchIndexesPanel } from "./SearchIndexesPanel";
import type { FilterState } from "../documents/savedFilters";
import { CreateIndexDialog } from "./CreateIndexDialog";
import { formatDuration } from "./indexDraft";

const ID_INDEX = "_id_";

function KeyChip({ indexKey }: { indexKey: IndexKey }) {
  return (
    <span className="inline-flex h-6 items-center gap-1 rounded border bg-app px-1.5 font-mono text-xs">
      {indexKey.field}
      {indexKey.kind === "asc" ? (
        <ArrowUp aria-label="ascending" className="size-3 text-muted" />
      ) : indexKey.kind === "desc" ? (
        <ArrowDown aria-label="descending" className="size-3 text-muted" />
      ) : (
        <span className="font-sans text-xs text-syn-special">{indexKey.kind}</span>
      )}
    </span>
  );
}

function properties(index: IndexInfo): { label: string; title?: string }[] {
  return [
    ...(index.unique ? [{ label: "unique" }] : []),
    ...(index.sparse ? [{ label: "sparse" }] : []),
    ...(index.ttlSeconds !== null
      ? [{ label: `expires after ${formatDuration(index.ttlSeconds)}`, title: `${index.ttlSeconds} seconds` }]
      : []),
    ...(index.partialFilter !== null ? [{ label: "partial", title: JSON.stringify(index.partialFilter) }] : []),
    ...(index.hidden ? [{ label: "hidden", title: "Kept up to date but not used by queries" }] : []),
  ];
}

function Usage({ index }: { index: IndexInfo }) {
  if (index.usageCount === null) return <span className="text-subtle">—</span>;

  const since = index.usageSince ? new Date(index.usageSince) : null;
  const title = since && !Number.isNaN(since.getTime()) ? `Counted since ${since.toLocaleString(LOCALE)}` : undefined;

  return index.usageCount === 0 ? (
    <span title={title} className="text-muted">
      Not used
    </span>
  ) : (
    <span title={title}>{index.usageCount.toLocaleString(LOCALE)} uses</span>
  );
}

interface IndexesViewProps {
  // Shows the documents matching a filter, in the collection's Documents section.
  onShowDocuments?: (filter: FilterState) => void;
  // A production connection whose writes are locked: indexes can't be created or dropped.
  locked?: boolean;
  connectionId: string;
  database: string;
  collection: string;
}

export function IndexesView({ connectionId, database, collection, locked = false, onShowDocuments }: IndexesViewProps) {
  // Values that kept a unique index from being built, once the dialog that tried it is closed.
  const [duplicate, setDuplicate] = useState<Duplicate | null>(null);
  const [indexes, setIndexes] = useState<IndexInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // Name of the index whose removal is waiting for a second click.
  const [confirm, confirmDialog] = useConfirm();
  const [dropping, setDropping] = useState<string | null>(null);
  const latestRequest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latestRequest.current;
    setLoading(true);

    try {
      const next = await mongoApiService.listIndexes(connectionId, database, collection);

      if (request === latestRequest.current) {
        setIndexes(next);
        setError(null);
      }
    } catch (cause) {
      if (request === latestRequest.current) setError(errorMessage(cause, "Failed to load indexes"));
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, [connectionId, database, collection]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (index: NewIndex) => {
    try {
      await mongoApiService.createIndex(connectionId, database, collection, index);
    } catch (cause) {
      if (cause instanceof ServerError && cause.duplicate) setDuplicate(cause.duplicate);
      throw cause;
    }

    setDuplicate(null);
    setCreating(false);
    await load();
  };

  // Dropping can't be undone: it asks first.
  const handleDrop = async (name: string) => {
    const dropped = await confirm({
      title: `Drop the index ${name}?`,
      description: `Queries of ${database}.${collection} that use it will scan the documents instead, until it is created again.`,
      confirmLabel: "Drop index",
    });
    if (!dropped) return;
    setDropping(name);

    try {
      await mongoApiService.dropIndex(connectionId, database, collection, name);
      await load();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to drop the index"));
    } finally {
      setDropping(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {confirmDialog}
      <div className="flex h-8 shrink-0 items-center gap-1 border-b bg-panel pr-1.5 pl-3 text-xs text-muted select-none">
        <span>
          {indexes === null ? "Loading…" : `${indexes.length} ${indexes.length === 1 ? "index" : "indexes"}`}
        </span>
        {loading && <LoaderCircle className="ml-1 size-3.5 animate-spin text-subtle" />}
        <div className="flex-1" />
        <button
          type="button"
          disabled={locked}
          title={locked ? "Writes are locked on this production connection" : undefined}
          onClick={() => setCreating(true)}
          className="mr-1 flex h-6 items-center gap-1 rounded border px-1.5 hover:bg-hover hover:text-fg disabled:pointer-events-none disabled:opacity-50"
        >
          <Plus className="size-3.5" />
          Create index
        </button>
        <IconButton label="Refresh" disabled={loading} onClick={() => void load()}>
          <RefreshCw />
        </IconButton>
      </div>

      {error && (
        <p role="alert" className="shrink-0 border-b bg-danger/10 px-3 py-2 font-mono text-xs break-words text-danger">
          {error}
        </p>
      )}
      {duplicate && onShowDocuments && (
        <DuplicateNotice
          duplicate={duplicate}
          onDismiss={() => setDuplicate(null)}
          onShow={(filter) => {
            setDuplicate(null);
            onShowDocuments(filter);
          }}
        />
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {indexes?.length === 0 && (
          <p className="p-6 text-center text-muted">
            No indexes: every query reads the whole collection. Create one for the fields you filter or sort by.
          </p>
        )}
        {indexes && indexes.length > 0 && (
          <table className="w-full border-separate border-spacing-0 text-xs">
            <thead>
              <tr className="text-left text-muted">
                {["Name", "Fields", "Properties", "Size", "Usage", ""].map((heading, column) => (
                  <th key={column} className="sticky top-0 h-7 border-b bg-panel px-3 font-medium whitespace-nowrap">
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {indexes.map((index) => (
                <tr key={index.name} className="group hover:bg-hover">
                  <td className="border-b px-3 py-1.5 font-mono whitespace-nowrap">{index.name}</td>
                  <td className="border-b px-3 py-1.5">
                    <span className="flex flex-wrap gap-1">
                      {index.keys.map((key) => (
                        <KeyChip key={key.field} indexKey={key} />
                      ))}
                    </span>
                  </td>
                  <td className="border-b px-3 py-1.5">
                    <span className="flex flex-wrap gap-1">
                      {properties(index).map((property) => (
                        <span
                          key={property.label}
                          title={property.title}
                          className="rounded border px-1.5 py-px text-xs whitespace-nowrap text-muted"
                        >
                          {property.label}
                        </span>
                      ))}
                    </span>
                  </td>
                  <td className="border-b px-3 py-1.5 whitespace-nowrap">
                    {index.sizeBytes === null ? <span className="text-subtle">—</span> : formatBytes(index.sizeBytes)}
                  </td>
                  <td className="border-b px-3 py-1.5 whitespace-nowrap">
                    <Usage index={index} />
                  </td>
                  <td className="w-px border-b px-2 py-1 whitespace-nowrap">
                    {index.name === ID_INDEX || locked ? null : dropping === index.name ? (
                      <LoaderCircle className="size-3.5 animate-spin text-subtle" />
                    ) : (
                      <IconButton
                        label={`Drop index ${index.name}`}
                        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                        onClick={() => void handleDrop(index.name)}
                      >
                        <Trash2 />
                      </IconButton>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="max-w-4xl p-3">
          <SearchIndexesPanel connectionId={connectionId} database={database} collection={collection} locked={locked} />
        </div>
      </div>

      {creating && (
        <CreateIndexDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          onClose={() => setCreating(false)}
          onCreate={handleCreate}
        />
      )}
    </div>
  );
}
