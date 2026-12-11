import { ChevronRight, Lock, LockOpen, PanelTop } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { mongoApiService, type Environment } from "../../services/mongoApiService";
import { EnvironmentBadge } from "../connections/environment";
import { DocumentsView } from "../documents/DocumentsView";
import type { FilterState } from "../documents/savedFilters";
import { ChangeHistory } from "../history/ChangeHistory";
import { IndexesView } from "../indexes/IndexesView";
import { AggregationsView } from "../aggregations/AggregationsView";
import { SchemaPanel } from "../schemaView/SchemaPanel";
import { ValidationView } from "../validation/ValidationView";
import { ChangesView } from "../changes/ChangesView";
import { CollectionStatsPanel } from "../stats/CollectionStatsPanel";
import { CollectionIcon } from "./ExplorerTree";
import { SHELL_TYPE, type CollectionTab } from "./useExplorer";
import { ShellView } from "../shell/ShellView";
import { TabIdContext, useTabCommands, useTabState } from "../../app/commands";

type Section = "documents" | "aggregations" | "schema" | "validation" | "changes" | "indexes" | "history" | "info";

const SECTIONS: { id: Section; label: string; hint: string }[] = [
  { id: "documents", label: "Documents", hint: "Browse, filter and edit the documents" },
  { id: "aggregations", label: "Aggregations", hint: "Build a pipeline stage by stage" },
  { id: "schema", label: "Schema", hint: "The fields the documents have, and their types" },
  { id: "indexes", label: "Indexes", hint: "Create, hide and drop indexes" },
  { id: "validation", label: "Validation", hint: "The rules every inserted or updated document must follow" },
  { id: "changes", label: "Live changes", hint: "Watch inserts, updates and deletes as they happen" },
  { id: "history", label: "Undo history", hint: "The changes made from this app, each with a way to undo it" },
  { id: "info", label: "Statistics", hint: "Sizes, counts and the collection's options" },
];

interface CollectionViewProps {
  tab: CollectionTab;
  connectionName: string;
  environment: Environment;
  // Whether a production connection's writes are unlocked.
  writesUnlocked: boolean;
  onSetWritesUnlocked: (unlocked: boolean) => Promise<void>;
  // Opens a collection of the same database with a filter.
  onOpenCollection: (collection: string, filter: FilterState) => void;
}

export function CollectionView({
  tab,
  connectionName,
  environment,
  writesUnlocked,
  onSetWritesUnlocked,
  onOpenCollection,
}: CollectionViewProps) {
  const [section, setSection] = useState<Section>("documents");
  const [confirm, confirmDialog] = useConfirm();
  // The latest filter asked for from outside the documents: from the command palette, or from another section.
  const [filterRequest, setFilterRequest] = useState(tab.filterRequest);

  useEffect(() => {
    if (!tab.filterRequest) return;
    setFilterRequest(tab.filterRequest);
    setSection("documents");
  }, [tab.filterRequest]);

  // A query from the history goes to the section it ran in.
  const reopen = tab.reopen;
  useEffect(() => {
    if (reopen?.kind === "json") setSection("documents");
    if (reopen?.kind === "pipeline") setSection("aggregations");
  }, [reopen]);

  const showDocuments = (state: FilterState) => {
    setFilterRequest({ state, nonce: Date.now() });
    setSection("documents");
  };
  const [lockError, setLockError] = useState<string | null>(null);
  const production = environment === "production";
  const locked = production && !writesUnlocked;

  const setUnlocked = async (unlocked: boolean) => {
    if (
      unlocked &&
      !(await confirm({
        title: "Unlock writes on production?",
        description: `${connectionName} will accept changes until you lock it again or disconnect. Every change to a document still asks first.`,
        confirmLabel: "Unlock writes",
      }))
    ) {
      return;
    }

    onSetWritesUnlocked(unlocked)
      .then(() => setLockError(null))
      .catch((cause) => setLockError(errorMessage(cause, "Failed to change the write lock")));
  };
  const { collection, database } = tab;

  // The options the sidebar read may be old (validation rules applied since, say): Statistics reads them again.
  const [readOptions, setReadOptions] = useState<Record<string, unknown> | null>(null);
  useEffect(() => {
    if (section !== "info") return;
    let cancelled = false;
    mongoApiService
      .getCollections(tab.connectionId, database)
      .then((collections) => {
        const found = collections.find((other) => other.name === collection.name);
        if (!cancelled && found) setReadOptions(found.options ?? {});
      })
      .catch(() => {
        // The options the sidebar read are shown instead.
      });
    return () => {
      cancelled = true;
    };
  }, [section, tab.connectionId, database, collection.name]);

  const options = Object.fromEntries(
    Object.entries(readOptions ?? collection.options ?? {}).filter(([, value]) => value !== null),
  );
  const hasOptions = Object.keys(options).length > 0;
  const isShell = collection.type === SHELL_TYPE;
  // Views have no indexes of their own; only regular collections are edited, so only they have a history.
  const sections = SECTIONS.filter(
    ({ id }) =>
      (id !== "indexes" || collection.type !== "View") &&
      ((id !== "history" && id !== "validation" && id !== "changes") || collection.type === "Collection"),
  );

  useTabState(tab.id, { section, reveal: (id) => setSection(id as Section) });
  useTabCommands(
    "sections",
    isShell
      ? []
      : [
          ...sections.map(({ id, label, hint }) => ({
            id: `section:${id}`,
            label: `Go to ${label}`,
            keywords: `section ${hint}`,
            icon: <PanelTop />,
            run: () => setSection(id),
          })),
          ...(production
            ? [
                {
                  id: "writes",
                  label: locked ? "Unlock writes on this connection" : "Lock writes on this connection",
                  keywords: "production read-only",
                  icon: locked ? <LockOpen /> : <Lock />,
                  run: () => void setUnlocked(locked),
                },
              ]
            : []),
        ],
    tab.id,
  );

  return (
    <TabIdContext.Provider value={tab.id}>
    <div className="flex min-h-0 flex-1 flex-col">
      {/* One row: the sections, and on the right where the collection is. The sections never give way: where the
          window is narrow the path goes, the tab naming the collection already; a shell, without sections, keeps it.
          The sections scroll sideways only: their underline reaching a pixel below must not bring scroll bars. */}
      <div className="@container flex shrink-0 items-stretch border-b px-2 text-xs select-none">
        {!isShell && (
          <div role="tablist" aria-label="Sections of the collection" className="flex min-w-0 shrink-0 overflow-x-auto overflow-y-hidden">
            {sections.map(({ id, label, hint }) => (
              <button
                key={id}
                type="button"
                role="tab"
                title={hint}
                aria-selected={section === id}
                onClick={() => setSection(id)}
                className={cn(
                  // Tighter where the window is narrow, so that every section still fits.
                  "-mb-px mx-0.5 h-8 shrink-0 border-b-2 px-2.5 whitespace-nowrap @max-2xl:mx-0 @max-2xl:px-1.5",
                  section === id
                    ? "border-accent font-medium text-fg"
                    : "border-transparent text-muted hover:border-line hover:text-fg",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div
          className={cn(
            "flex h-8 min-w-0 items-center gap-1.5 text-muted",
            isShell ? "pl-2" : "ml-auto pl-6 @max-4xl:hidden",
          )}
        >
          {/* The collection's name gives way last: connection and database are shortened first. */}
          <span className="min-w-0 truncate">{connectionName}</span>
          <EnvironmentBadge environment={environment} />
          <ChevronRight className="size-3 shrink-0 text-subtle" />
          <span className="min-w-0 truncate">{database}</span>
          {!isShell && (
            <>
              <ChevronRight className="size-3 shrink-0 text-subtle" />
              <CollectionIcon type={collection.type} />
              <span className="max-w-[60%] shrink-0 truncate font-medium text-fg" title={collection.name}>
                {collection.name}
              </span>
              {collection.type !== "Collection" && (
                <span className="ml-1 shrink-0 rounded border px-1.5 py-px text-xs">{collection.type}</span>
              )}
            </>
          )}
          {isShell && <span className="font-medium text-fg">· Shell</span>}
        </div>
      </div>

      {confirmDialog}
      {production && (
        <div
          role="status"
          className="flex shrink-0 items-center gap-2 border-b bg-danger/10 py-1 pr-2 pl-4 text-xs text-danger"
        >
          {locked ? <Lock className="size-3.5 shrink-0" /> : <LockOpen className="size-3.5 shrink-0" />}
          <span className="font-semibold">Production</span>
          <span className="min-w-0 flex-1 truncate">
            {lockError ??
              (locked
                ? "Read-only: writes are locked for this connection."
                : "Writes are unlocked. Every change to a document asks first.")}
          </span>
          <Button variant="ghost" className="h-6 shrink-0 px-2 text-xs" onClick={() => void setUnlocked(locked)}>
            {locked ? "Unlock writes" : "Lock writes"}
          </Button>
        </div>
      )}

      {isShell && (
        <ShellView
          connectionId={tab.connectionId}
          database={database}
          locked={locked}
          production={production}
          request={reopen?.kind === "shell" ? reopen : undefined}
        />
      )}

      {!isShell && (
        <>
      {/* Kept mounted so the query and its results survive a visit to the other sections. */}
      <div hidden={section !== "documents"} className="flex min-h-0 flex-1 flex-col">
        <DocumentsView
          connectionId={tab.connectionId}
          database={database}
          collection={collection.name}
          readOnly={collection.type !== "Collection"}
          locked={locked}
          confirmWrites={production}
          filterRequest={filterRequest}
          jsonRequest={reopen?.kind === "json" ? reopen : undefined}
          onOpenCollection={(name, filter) => (name === collection.name ? showDocuments(filter) : onOpenCollection(name, filter))}
          onScreen={section === "documents"}
        />
      </div>

      {/* Kept mounted, like the documents, so that a pipeline survives a visit to the other sections. */}
      <div hidden={section !== "aggregations"} className="flex min-h-0 flex-1 flex-col">
        <AggregationsView
          connectionId={tab.connectionId}
          database={database}
          collection={collection.name}
          locked={locked}
          production={production}
          request={reopen?.kind === "pipeline" ? reopen : undefined}
        />
      </div>

      {/* Kept mounted, so that watching goes on while other sections are used. */}
      {collection.type === "Collection" && (
        <div hidden={section !== "changes"} className="flex min-h-0 flex-1 flex-col">
          <ChangesView connectionId={tab.connectionId} database={database} collection={collection.name} />
        </div>
      )}

      {/* Kept once analyzed, so that switching sections doesn't read the sample again. */}
      <div hidden={section !== "schema"} className="flex min-h-0 flex-1 flex-col">
        <SchemaPanel
          connectionId={tab.connectionId}
          database={database}
          collection={collection.name}
          active={section === "schema"}
          onShowDocuments={showDocuments}
        />
      </div>
        </>
      )}

      {section === "validation" && (
        <ValidationView
          connectionId={tab.connectionId}
          database={database}
          collection={collection.name}
          active
          locked={locked}
          production={production}
        />
      )}

      {section === "indexes" && (
        <IndexesView connectionId={tab.connectionId} database={database} collection={collection.name} locked={locked} onShowDocuments={showDocuments} />
      )}

      {section === "history" && (
        <ChangeHistory
          connectionId={tab.connectionId}
          database={database}
          collection={collection.name}
          locked={locked}
          confirmWrites={production}
        />
      )}

      {section === "info" && (
        <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
          {/* A view holds no data of its own, so it has no statistics. */}
          {collection.type !== "View" && (
            <CollectionStatsPanel connectionId={tab.connectionId} database={database} collection={collection.name} />
          )}
          <section className="max-w-3xl rounded-lg border bg-panel">
            <h2 className="border-b px-4 py-2.5 text-xs font-semibold tracking-wide text-muted uppercase">
              Collection options
            </h2>
            {hasOptions ? (
              <pre className="overflow-x-auto p-4 font-mono text-xs leading-relaxed">
                {JSON.stringify(options, null, 2)}
              </pre>
            ) : (
              <p className="p-4 text-muted">No options set.</p>
            )}
          </section>
        </div>
      )}
    </div>
    </TabIdContext.Provider>
  );
}
