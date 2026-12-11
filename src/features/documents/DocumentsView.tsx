import {
  ArrowLeftRight,
  BarChartHorizontal,
  Braces,
  ChevronLeft,
  CircleCheck,
  ChevronRight,
  Code,
  CopyPlus,
  Download,
  List,
  LoaderCircle,
  Plus,
  RefreshCw,
  Replace,
  PanelRight,
  Search,
  ShieldCheck,
  Table2,
  Redo2,
  Undo2,
  Upload,
  WrapText,
  X,
} from "lucide-react";
import { setDensity, useDensity } from "../../lib/density";
import { useReportTabStatus } from "../../app/tabStatus";
import { openDialog } from "../activity/jobs";
import { TimeMachineDialog } from "../timeline/TimeMachineDialog";
import { useColumnProfilesSetting } from "./ColumnProfile";
import { useTabCommands, type TabCommand } from "../../app/commands";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { ServerError, type Duplicate, type IndexKey, type NewIndex, type QueryPlan } from "../../services/mongoApiService";
import { canFollow, filterOn } from "../references/references";
import { CompareDialog } from "../compare/CompareDialog";
import { sameSide, useCompare, type CompareSide } from "../compare/compareContext";
import { ComparePlaceDialog } from "../compare/ComparePlaceDialog";
import { MarkedBar } from "../compare/MarkedBar";
import { connectionName, useWorkspace } from "../../app/workspace";
import { ReferrersDialog } from "../references/ReferrersDialog";
import { BulkChangeDialog } from "./BulkChangeDialog";
import { FieldDistributionDialog } from "../distribution/FieldDistributionDialog";
import { DataQualityDialog } from "../quality/DataQualityDialog";
import { SyncDialog } from "../sync/SyncDialog";
import { ImportDocumentsDialog } from "../import/ImportDocumentsDialog";
import { CreateIndexDialog } from "../indexes/CreateIndexDialog";
import { QueryPlanDialog } from "../plan/QueryPlanDialog";
import { CodeDialog } from "../codegen/CodeDialog";
import { LongValueDialog } from "../longValue/LongValueDialog";
import { makeEntry, rememberQuery as rememberInHistory } from "../queryHistory/queryHistory";
import { parseShell } from "../../lib/shellSyntax";
import { PlanBadge } from "../plan/PlanBadge";
import { DuplicateNotice } from "./DuplicateNotice";
import { announceChange, useCollectionChanges } from "../../lib/collectionEvents";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { Input } from "../../components/ui/field";
import { cn } from "../../lib/cn";
import { errorMessage, LOCALE } from "../../lib/format";
import { readStored, writeStored } from "../../lib/storage";
import { ExportDocumentsDialog } from "../export/ExportDocumentsDialog";
import { mongoApiService, type ColumnProfile, type BulkAction, type DocumentPage, type DocumentQuery, type EJson } from "../../services/mongoApiService";
import { classify } from "../../lib/ejson";
import { DocumentActionsContext, documentKey, type DocumentActions, type ValueTarget } from "./documentActions";
import { DocumentEditor } from "./DocumentEditor";
import { DocumentCard, DocumentList, OpenLocationContext } from "./DocumentList";
import { DocumentMenu, type DocumentTarget } from "./DocumentMenu";
import { ColumnsMenu } from "./ColumnsMenu";
import { MoreActionsMenu } from "./MoreActionsMenu";
import { columnFields, loadLayout, saveLayout, type ColumnLayout } from "./columns";
import { DocumentTable } from "./DocumentTable";
import { arrayWithoutItem, editTypeOf, valueAt, withoutId } from "./edit";
import {
  compileFilter,
  hasSearch,
  withoutCondition,
  compileSort,
  mergeSchema,
  type FieldInfo,
  type Condition,
  type FilterItem,
  type MatchMode,
  type Operator,
  type Sort,
} from "./filter";
import { FilterBar } from "./FilterBar";
import { InsertDocumentDialog } from "./InsertDocumentDialog";
import { DocumentEditorDialog } from "./DocumentEditorDialog";
import {
  describeState,
  EMPTY_FILTERS,
  parseCollectionFilters,
  recordRecent,
  saveFilter,
  toConditions,
  toState,
  type CollectionFilters,
  type FilterState,
} from "./savedFilters";
import { SavedFiltersMenu } from "./SavedFiltersMenu";
import { ExportFiltersDialog } from "./ExportFiltersDialog";
import { FilterParametersDialog } from "./FilterParametersDialog";
import { hasAsks } from "./filterParameters";
import { ImportFiltersDialog } from "./ImportFiltersDialog";
import { FieldAdder, FieldRenamer, ValueEditor } from "./ValueEditor";
import { ValueMenu } from "./ValueMenu";
import { CopyDocumentsDialog, type CopyScope } from "../copy/CopyDocumentsDialog";

type ViewMode = "list" | "table";

const VIEW_KEY = "documentView";
const PAGE_SIZES = [25, 50, 100, 200];
const INITIAL_QUERY: DocumentQuery = { filter: "", sort: "", skip: 0, limit: 50 };
// Documents read at random when a tab opens, to learn the fields beyond the first page.
const SAMPLE_SIZE = 500;
const SUGGESTED_VALUES = 100;
// How long the bar offering to undo the last change stays up.
const UNDO_BAR_MS = 10_000;

interface UndoableChange {
  id: string;
  label: string;
}

// Whether the table shows long values on several lines, for every collection.
const WRAP_KEY = "taliaturi.wrapValues";

// The filter or sort of the query, as Extended JSON text; empty or unreadable is none.
function readQueryPart(text: string): EJson | null {
  try {
    return text.trim() ? parseShell(text) : null;
  } catch {
    return null;
  }
}

interface DocumentsViewProps {
  connectionId: string;
  database: string;
  collection: string;
  // Views and time series can't be edited value by value.
  readOnly: boolean;
  // A production connection whose writes are locked: nothing can be changed.
  locked?: boolean;
  // A production connection: every change asks first.
  confirmWrites?: boolean;
  // A filter chosen outside this view (from the command palette) to show instead of the current one.
  filterRequest?: { state: FilterState; nonce: number };
  // A filter written as JSON to put back, from the query history.
  jsonRequest?: { filter: string; sort: string; nonce: number };
  // Opens a collection of the same database with a filter, e.g. to show the document a value refers to.
  onOpenCollection?: (collection: string, filter: FilterState) => void;
  // Whether its section is the one on screen: the status bar speaks of the documents only then.
  onScreen?: boolean;
}

type FieldInsert = { location: string; position: "before" | "after" };

// A button of the results bar; its label gives way to the icon alone, and its margin shrinks, when the bar is
// narrower than every label needs (62rem, measured with a filter, its index and the table's buttons).
const toolClass = "@min-[62rem]:mr-2 flex h-6 shrink-0 items-center gap-1 rounded border px-1.5 hover:bg-hover hover:text-fg";
const toolLabel = "hidden @min-[62rem]:inline";

export function DocumentsView({
  connectionId,
  database,
  collection,
  readOnly: viewOnly,
  locked = false,
  confirmWrites = false,
  filterRequest,
  jsonRequest,
  onOpenCollection,
  onScreen = true,
}: DocumentsViewProps) {
  const readOnly = viewOnly || locked;
  const [confirm, confirmDialog] = useConfirm();
  // Resolves to whether a change may go ahead: always, except on production where it asks.
  const approve = (action: string) =>
    confirmWrites
      ? confirm({
          title: "Change production data?",
          description: `${action} in ${database}.${collection}, on a production connection.`,
          confirmLabel: "Apply on production",
        })
      : Promise.resolve(true);
  // A tab opened for a requested filter starts with it, so the first query is already the filtered one.
  const [initial] = useState(() => {
    // A filter that asks for values starts unfiltered, until they are given.
    const requested = filterRequest && !hasAsks(filterRequest.state) ? filterRequest.state : undefined;
    const conditions = requested ? toConditions(requested) : [];
    const match: MatchMode = requested?.match ?? "all";
    const sort = requested?.sort ?? null;

    return {
      conditions,
      match,
      sort,
      query: { ...INITIAL_QUERY, filter: compileFilter(conditions, match), sort: compileSort(sort) },
    };
  });

  // The filter is built from conditions; JSON mode is the escape hatch for anything they can't express.
  const [conditions, setConditions] = useState<FilterItem[]>(initial.conditions);
  const [match, setMatch] = useState<MatchMode>(initial.match);
  const [sort, setSort] = useState<Sort | null>(initial.sort);
  const [jsonMode, setJsonMode] = useState(false);
  const [filterDraft, setFilterDraft] = useState("");
  const [sortDraft, setSortDraft] = useState("");

  const [query, setQuery] = useState(initial.query);
  const [page, setPage] = useState<DocumentPage | null>(null);
  // Offset of the page currently displayed, which lags behind `query.skip` while loading.
  const [pageSkip, setPageSkip] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Fields seen in every page loaded so far, so suggestions survive a filter with no results.
  const [fields, setFields] = useState<FieldInfo[]>([]);
  // The filter is compiled outside of render, where only a ref has the latest fields.
  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;
  // A search looks in the fields known so far. A tab that opens with one waits for the sample of the
  // collection, so that its first query already looks everywhere.
  const [sampled, setSampled] = useState(false);
  const waitingForSample = !sampled && hasSearch(initial.conditions);
  const [view, setView] = useState<ViewMode>(() => (readStored(VIEW_KEY) === "table" ? "table" : "list"));
  // Columns of the table view, remembered per collection.
  const [columnLayout, setColumnLayout] = useState<ColumnLayout>(() => loadLayout(connectionId, database, collection));
  const [valueTarget, setValueTarget] = useState<ValueTarget | null>(null);
  // With `append`, an object or an array opens with a new row to add a field or an item to it.
  const [editTarget, setEditTarget] = useState<(ValueTarget & { append?: boolean }) | null>(null);
  const [documentTarget, setDocumentTarget] = useState<DocumentTarget | null>(null);
  const [addFieldTarget, setAddFieldTarget] = useState<DocumentTarget | null>(null);
  const [renameTarget, setRenameTarget] = useState<ValueTarget | null>(null);
  // The document edited in place, by its `documentKey`.
  const [editingKey, setEditingKey] = useState<string | null>(null);
  // Where the document being edited in place got an empty field to fill in, when it did.
  const [editInsert, setEditInsert] = useState<FieldInsert | null>(null);
  // In the table, the document shown whole beside it (its `documentKey`), with a value to show open.
  const [details, setDetails] = useState<{ key: string; location: string | null } | null>(null);
  const [editNonce, setEditNonce] = useState(0);
  const [inserting, setInserting] = useState(false);
  // Position in the page of the document being edited as a whole.
  const [editingDocument, setEditingDocument] = useState<number | null>(null);
  const [changingAll, setChangingAll] = useState(false);
  // A saved filter waiting for the values it asks for.
  const [asking, setAsking] = useState<{ state: FilterState; name: string | null } | null>(() =>
    filterRequest && hasAsks(filterRequest.state) ? { state: filterRequest.state, name: null } : null,
  );
  const [exportingFilters, setExportingFilters] = useState(false);
  const [checkingQuality, setCheckingQuality] = useState(false);
  const [wrapValues, setWrapValues] = useState(() => readStored(WRAP_KEY) === "true");
  const [viewing, setViewing] = useState<{ field: string; value: EJson } | null>(null);
  const [coding, setCoding] = useState(false);
  // How the server runs the filter on screen, for the badge in the results bar.
  const [plan, setPlan] = useState<QueryPlan | null>(null);
  const [planVersion, setPlanVersion] = useState(0);
  const [explaining, setExplaining] = useState(false);
  const [indexKeys, setIndexKeys] = useState<IndexKey[] | null>(null);
  const [importingFilters, setImportingFilters] = useState(false);
  // Bumped when the saved filters of this collection change elsewhere, to read them again.
  const [filtersVersion, setFiltersVersion] = useState(0);
  // The field whose values are being counted; an empty string while the user picks one.
  const [distributionOf, setDistributionOf] = useState<string | null>(null);
  // The _id whose referring documents are being looked for.
  const [referrersOf, setReferrersOf] = useState<EJson | null>(null);
  // The columns the table shows, and how their values spread in a sample of the filter's documents.
  const [shownColumns, setShownColumns] = useState<string[]>([]);
  // Every _id differs from the others: its spread would say nothing.
  const profileColumns = useCallback(
    (columns: string[]) => setShownColumns(columns.filter((column) => column !== "_id")),
    [],
  );
  const [profiles, setProfiles] = useState<Map<string, ColumnProfile>>(new Map());
  const profilesShown = useColumnProfilesSetting();
  // The _id of the document whose history is open.
  const [historyOf, setHistoryOf] = useState<EJson | null>(null);
  const compare = useCompare();
  const workspace = useWorkspace();
  const [comparing, setComparing] = useState<{ left: CompareSide; right: CompareSide } | null>(null);
  // The document to look for elsewhere by its _id.
  const [placing, setPlacing] = useState<CompareSide | null>(null);
  // Collections that all hold a document with the _id a value refers to, to choose from.
  const [referenceChoice, setReferenceChoice] = useState<{ value: EJson; collections: string[] } | null>(null);
  // Saved and recent filters of this collection. `null` until loaded: nothing is written before that,
  // so a failed or slow load can never replace what is stored with an empty list.
  const [stored, setStored] = useState<CollectionFilters | null>(null);
  const [storedError, setStoredError] = useState<string | null>(null);
  const latestRequest = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // Changes made in this tab that can still be undone with Ctrl+Z, latest last.
  const undoStack = useRef<UndoableChange[]>([]);
  // Changes undone in this tab that can be made again with Ctrl+Y, latest last; a new change empties it.
  const redoStack = useRef<UndoableChange[]>([]);
  // Values the latest refused write would have duplicated, with a way to show who holds them.
  const [duplicate, setDuplicate] = useState<Duplicate | null>(null);
  // The latest change, offered for undoing for a few seconds.
  const [undoOffer, setUndoOffer] = useState<UndoableChange | null>(null);
  // What was just done that has nothing to undo, such as an index created, said for a few seconds.
  const [notice, setNotice] = useState<string | null>(null);
  // The latest change undone, offered for making again for a few seconds.
  const [redoOffer, setRedoOffer] = useState<UndoableChange | null>(null);
  const [undoing, setUndoing] = useState(false);
  // Identifies this tab in announcements of changes, so that it ignores its own.
  const [source] = useState(() => crypto.randomUUID());
  const ref = { connectionId, database, collection };

  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .getCollectionFilters(connectionId, database, collection)
      .then((value) => {
        if (!cancelled) setStored(parseCollectionFilters(value));
      })
      .catch((cause) => {
        if (!cancelled) setStoredError(errorMessage(cause, "Failed to load saved filters"));
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId, database, collection, filtersVersion]);

  const persist = (next: CollectionFilters) => {
    setStored(next);
    mongoApiService
      .setCollectionFilters(connectionId, database, collection, next)
      .then(() => setStoredError(null))
      .catch((cause) => setStoredError(errorMessage(cause, "Failed to store saved filters")));
  };

  // Runs after each successful load, with the state that produced it.
  const rememberQuery = useRef(() => {});
  rememberQuery.current = () => {
    const where = { connectionId, database, collection };
    if (jsonMode) {
      if (query.filter || query.sort) {
        rememberInHistory(makeEntry(where, { kind: "json", filter: query.filter, sort: query.sort }));
      }
      return;
    }

    const state = toState(conditions, match, sort);
    if (state.conditions.length > 0 || state.sort) {
      rememberInHistory(makeEntry(where, { kind: "filter", state, filter: query.filter, sort: query.sort }));
    }
    if (!stored) return;
    const recent = recordRecent(stored.recent, state);
    if (recent !== stored.recent) persist({ ...stored, recent });
  };

  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .sampleDocuments(connectionId, database, collection, SAMPLE_SIZE)
      .then((sample) => {
        if (!cancelled) setFields((known) => mergeSchema(known, sample));
      })
      .catch(() => {
        // The sample only widens searches and suggestions; the first page still gives the fields.
      })
      .finally(() => {
        if (!cancelled) setSampled(true);
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId, database, collection]);

  // Once the sample is in, a search already applied is run again over the fields it revealed.
  useEffect(() => {
    if (!sampled || jsonMode || !hasSearch(conditions)) return;

    const filter = compileFilter(conditions, match, fieldsRef.current);
    setQuery((current) => (current.filter === filter ? current : { ...current, filter, skip: 0 }));
    // Only when the sample arrives: later changes to the filter compile it themselves.
  }, [sampled]);

  useEffect(() => {
    if (waitingForSample) return;

    const request = ++latestRequest.current;
    setLoading(true);

    mongoApiService
      .findDocuments(connectionId, database, collection, query)
      .then((next) => {
        // A newer query may have started while this one was running.
        if (request !== latestRequest.current) return;

        setPage(next);
        setPageSkip(query.skip);
        setFields((known) => mergeSchema(known, next.documents));
        setError(null);
        rememberQuery.current();
        // Back to the first documents, keeping the columns in view where they were.
        scroller.current?.scrollTo({ top: 0 });
      })
      .catch((cause) => {
        if (request === latestRequest.current) {
          setError(errorMessage(cause, "Failed to load documents"));
        }
      })
      .finally(() => {
        if (request === latestRequest.current) setLoading(false);
      });
  }, [connectionId, database, collection, query, waitingForSample]);

  // The plan is asked for without running the query, once the filter or sort settles.
  useEffect(() => {
    setPlan(null);
    if (!query.filter && !query.sort) return;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      mongoApiService
        .explainFilter(connectionId, database, collection, query.filter, query.sort, query.limit, false)
        .then((next) => !cancelled && setPlan(next))
        .catch(() => {
          // The badge is a hint; a filter the server can't explain shows its error when it runs.
        });
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [connectionId, database, collection, query.filter, query.sort, query.limit, planVersion]);

  const handleCreateIndex = async (index: NewIndex) => {
    if (!(await approve(`Create the index ${index.keys.map((key) => key.field).join(", ")}`))) {
      setIndexKeys(null);
      return;
    }

    await mongoApiService.createIndex(connectionId, database, collection, index);
    setIndexKeys(null);
    setPlanVersion((version) => version + 1);
    setNotice(`Created the index ${index.name ?? `on ${index.keys.map((key) => key.field).join(", ")}`}.`);
  };

  // Every change to the visual filter runs immediately, from the first page.
  const applyBuilder = useCallback((nextConditions: FilterItem[], nextMatch: MatchMode, nextSort: Sort | null) => {
    setConditions(nextConditions);
    setMatch(nextMatch);
    setSort(nextSort);
    setQuery((current) => ({
      ...current,
      filter: compileFilter(nextConditions, nextMatch, fieldsRef.current),
      sort: compileSort(nextSort),
      skip: 0,
    }));
  }, []);

  // Values worth suggesting for a condition: those found where the rest of the filter already narrows to.
  const suggestValues = useCallback(
    (field: string, excluding?: string) => {
      const others = excluding ? withoutCondition(conditions, excluding) : conditions;

      return mongoApiService.fieldValues(
        connectionId,
        database,
        collection,
        compileFilter(others, match, fieldsRef.current),
        field,
        SUGGESTED_VALUES,
      );
    },
    [connectionId, database, collection, conditions, match],
  );

  // Documents can be changed in a regular collection, when they have an _id to address them by.
  const canModify = useCallback(
    (documentIndex: number) => !readOnly && page?.documents[documentIndex]?._id !== undefined,
    [page, readOnly],
  );

  const isIdPath = (location: string) => location === "_id" || location.startsWith("_id.");

  // Editable values are plain scalars; everything else has no text form to edit.
  const canEdit = useCallback(
    (target: ValueTarget) =>
      canModify(target.documentIndex) && !isIdPath(target.location) && editTypeOf(target.value) !== null,
    [canModify],
  );

  const canAddInside = useCallback(
    (target: ValueTarget) => canEdit(target) && classify(target.value).kind !== "scalar",
    [canEdit],
  );

  // A field of the document or of an object in it; one inside an array element can't be renamed in place.
  const canRename = useCallback(
    (target: ValueTarget) =>
      canModify(target.documentIndex) &&
      !isIdPath(target.location) &&
      !target.arrayElement &&
      target.location === target.field,
    [canModify],
  );

  const canRemove = (target: ValueTarget) => canModify(target.documentIndex) && !isIdPath(target.location);

  // The _id of the document marked for comparison, when it belongs to this collection.
  const marked = compare?.marked;
  const markedId =
    marked && marked.connectionId === connectionId && marked.database === database && marked.collection === collection
      ? JSON.stringify(marked.id)
      : null;

  const actions = useMemo<DocumentActions>(
    () => ({
      sort: jsonMode ? null : sort,
      onToggleSort: (field) => {
        const next: Sort | null =
          sort?.field !== field ? { field, direction: 1 } : sort.direction === 1 ? { field, direction: -1 } : null;

        setJsonMode(false);
        applyBuilder(conditions, match, next);
      },
      onValueClick: setValueTarget,
      onValueEdit: (target) => {
        // A double-click first opens the menu through its first click.
        setValueTarget(null);
        if (canEdit(target)) setEditTarget(target);
      },
      onAddInside: (target) => {
        setValueTarget(null);
        if (canAddInside(target)) setEditTarget({ ...target, append: true });
      },
      canAddInside,
      onRename: (target) => {
        setValueTarget(null);
        if (canRename(target)) setRenameTarget(target);
      },
      canRename,
      editingKey,
      renderEditor: (documentIndex) => editorRef.current(documentIndex),
      onEditDocument: (documentIndex) => startEditingRef.current(documentIndex),
      canModify,
      onDocumentMenu: setDocumentTarget,
      onFollow: (target) => followRef.current(target),
      onDistribution: setDistributionOf,
      isMarked: (document) =>
        markedId !== null && document._id !== undefined && JSON.stringify(document._id) === markedId,
      onUnmark: () => compare?.mark(null),
    }),
    [applyBuilder, canAddInside, canEdit, canModify, canRename, compare, conditions, editingKey, jsonMode, markedId, match, sort],
  );

  // Edits a document in place; from the table, the list takes over, where documents are edited.
  const startEditingRef = useRef((_documentIndex: number, _insert?: FieldInsert) => {});
  startEditingRef.current = (documentIndex: number, insert?: FieldInsert) => {
    const document = page?.documents[documentIndex];
    if (!document || !canModify(documentIndex)) return;

    // The table has no room to edit a document: it is edited in the details beside it.
    if (view === "table") setDetails({ key: documentKey(document, documentIndex), location: insert?.location ?? null });
    setEditInsert(insert ?? null);
    setEditingKey(documentKey(document, documentIndex));
    setEditNonce((nonce) => nonce + 1);
  };

  // The document as it is now on the server, or null when it is gone.
  const loadDocument = async (id: EJson) => {
    const found = await mongoApiService.findDocuments(connectionId, database, collection, {
      filter: JSON.stringify({ _id: id }),
      sort: "",
      skip: 0,
      limit: 1,
    });
    return found.documents[0] ?? null;
  };

  const handleUpdateDocument = async (edited: { [key: string]: EJson }, expected: { [key: string]: EJson }) => {
    if (!(await approve("Save the changes to a document"))) return;

    const changeId = crypto.randomUUID();
    const updated = await noticing(
      mongoApiService.updateDocument(connectionId, database, collection, expected, edited, changeId),
    );
    const at = page?.documents.findIndex((other) => JSON.stringify(other._id) === JSON.stringify(expected._id)) ?? -1;

    if (at >= 0) replaceDocument(at, updated);
    setEditingKey(null);
    changed(changeId, "Edited the document");
  };

  const editorRef = useRef((_documentIndex: number): ReactNode => null);
  editorRef.current = (documentIndex: number) => {
    const document = page?.documents[documentIndex];
    if (!document) return null;

    return (
      <DocumentEditor
        // A new start, such as inserting a field from a menu, opens the editor afresh.
        key={`${editingKey}:${editNonce}`}
        document={document}
        insert={editInsert ?? undefined}
        onCancel={() => setEditingKey(null)}
        onSave={handleUpdateDocument}
        loadCurrent={() => refreshDocument(document._id)}
      />
    );
  };

  // Opens the document a value refers to: the one with that _id, in whichever collection of the database holds it.
  const followRef = useRef((_target: ValueTarget) => {});
  followRef.current = (target: ValueTarget) => {
    if (!onOpenCollection) return;

    mongoApiService
      .findReferenced(connectionId, database, target.value, target.field)
      .then((collections) => {
        if (collections.length === 0) {
          setError(`No collection of ${database} has a document with this _id.`);
        } else if (collections.length === 1) {
          onOpenCollection(collections[0], filterOn("_id", target.value));
        } else {
          setReferenceChoice({ value: target.value, collections });
        }
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to look for the document")));
  };

  const replaceDocument = (documentIndex: number, updated: { [key: string]: EJson }) => {
    setPage(
      (current) =>
        current && {
          ...current,
          documents: current.documents.map((other, index) => (index === documentIndex ? updated : other)),
        },
    );
    setFields((known) => mergeSchema(known, [updated]));
    setError(null);
  };

  const handleValueFilter = (field: string, operator: Operator, value: EJson) => {
    setJsonMode(false);
    applyBuilder([...conditions, { id: crypto.randomUUID(), field, operator, value }], match, sort);
  };

  // Adds several conditions at once, e.g. to show the documents sharing a set of values.
  const handleAddConditions = (added: Omit<Condition, "id">[]) => {
    setJsonMode(false);
    applyBuilder([...conditions, ...added.map((condition) => ({ ...condition, id: crypto.randomUUID() }))], match, sort);
  };

  const handleValueSort = (field: string, direction: 1 | -1) => {
    setJsonMode(false);
    applyBuilder(conditions, match, { field, direction });
  };

  // Called once a change went through: it can now be undone, and other views of the collection refresh.
  const changed = (id: string, label: string) => {
    undoStack.current = [...undoStack.current.slice(-49), { id, label }];
    redoStack.current = [];
    setRedoOffer(null);
    setUndoOffer({ id, label });
    announceChange(ref, source);
  };

  const reload = () => setQuery((current) => ({ ...current }));

  // Passes a write's result or failure through, remembering what a refused write would have duplicated.
  const noticing = async <T,>(write: Promise<T>): Promise<T> => {
    try {
      return await write;
    } catch (cause) {
      if (cause instanceof ServerError && cause.duplicate) setDuplicate(cause.duplicate);
      throw cause;
    }
  };

  useCollectionChanges(ref, source, reload);

  // Read again for the filter applied and the columns shown, a moment after they settle; each refresh too.
  const shownKey = shownColumns.join("\n");
  useEffect(() => {
    if (view !== "table" || !profilesShown || !shownKey) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      mongoApiService
        .profileColumns(connectionId, database, collection, query.filter, shownKey.split("\n"))
        .then((list) => !cancelled && setProfiles(new Map(list.map((profile) => [profile.path, profile]))))
        .catch(() => {
          // The headers just show no profile: the table is what matters.
          if (!cancelled) setProfiles(new Map());
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [view, profilesShown, shownKey, connectionId, database, collection, query]);
  useCollectionChanges(ref, source, () => setFiltersVersion((version) => version + 1), "filters");

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), UNDO_BAR_MS / 2);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!undoOffer) return;

    const timer = window.setTimeout(() => setUndoOffer(null), UNDO_BAR_MS);
    return () => window.clearTimeout(timer);
  }, [undoOffer]);

  useEffect(() => {
    if (!redoOffer) return;

    const timer = window.setTimeout(() => setRedoOffer(null), UNDO_BAR_MS);
    return () => window.clearTimeout(timer);
  }, [redoOffer]);

  const undo = async (change: UndoableChange) => {
    if (undoing) return;
    if (!(await approve(`Undo "${change.label}"`))) return;
    setUndoing(true);

    noticing(mongoApiService.undoChange(change.id))
      .then((undone) => {
        undoStack.current = undoStack.current.filter((other) => other.id !== change.id);
        redoStack.current = [...redoStack.current.slice(-49), change];
        setUndoOffer(null);
        setRedoOffer(change);
        // A bulk change may be put back only in part; say what was left.
        setError(undone.note ?? null);
        reload();
        announceChange(ref, source);
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to undo")))
      .finally(() => setUndoing(false));
  };

  // Makes again a change undone in this tab, while nothing changed what the undo put back.
  const redo = async (change: UndoableChange) => {
    if (undoing) return;
    if (!(await approve(`Redo "${change.label}"`))) return;
    setUndoing(true);

    noticing(mongoApiService.redoChange(change.id))
      .then(() => {
        redoStack.current = redoStack.current.filter((other) => other.id !== change.id);
        undoStack.current = [...undoStack.current.slice(-49), change];
        setRedoOffer(null);
        setUndoOffer(change);
        setError(null);
        reload();
        announceChange(ref, source);
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to redo")))
      .finally(() => setUndoing(false));
  };

  // Ctrl+Z undoes the latest change made in this tab, Ctrl+Y (or Ctrl+Shift+Z) makes again the latest
  // undone, unless the key is meant for a text box, or the tab is not the one on screen.
  const undoLatest = useRef((_again: boolean) => {});
  undoLatest.current = (again: boolean) => {
    const stack = again ? redoStack.current : undoStack.current;
    const latest = stack[stack.length - 1];
    if (latest) void (again ? redo(latest) : undo(latest));
  };

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const again = key === "y" || (key === "z" && event.shiftKey);
      if (key !== "z" && key !== "y") return;
      if (key === "y" && event.shiftKey) return;

      const target = event.target as HTMLElement | null;
      const typing = target?.closest("input, textarea, select, [contenteditable=true]");
      const visible = root.current !== null && root.current.offsetParent !== null;

      if (typing || !visible || document.querySelector("[role=dialog]")) return;

      event.preventDefault();
      undoLatest.current(again);
    };

    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  // Reads a document again after a write refused over a change made elsewhere, and shows it as it is now.
  const refreshDocument = async (id: EJson) => {
    const current = await loadDocument(id);
    const at = page?.documents.findIndex((other) => JSON.stringify(other._id) === JSON.stringify(id)) ?? -1;

    if (current && at >= 0) replaceDocument(at, current);
    return current;
  };

  // The value at a target as it is now, or undefined when it is gone.
  const loadCurrentValue = (target: ValueTarget) => async () => {
    const document = page?.documents[target.documentIndex];
    if (!document) return undefined;

    const current = await refreshDocument(document._id);
    return current ? valueAt(current, target.location) : undefined;
  };

  const handleSaveValue = async (target: ValueTarget, value: EJson, expected: EJson) => {
    const document = page?.documents[target.documentIndex];
    if (!document) return;
    if (!(await approve(`Change ${target.location}`))) return;

    const changeId = crypto.randomUUID();
    const updated = await noticing(
      mongoApiService.updateField(
        connectionId,
        database,
        collection,
        { id: document._id, path: target.location, expected, value },
        changeId,
      ),
    );

    replaceDocument(target.documentIndex, updated);
    setEditTarget(null);
    changed(changeId, `Changed ${target.location}`);
  };

  const handleRemoveField = async (target: ValueTarget) => {
    const document = page?.documents[target.documentIndex];
    if (!document) return;
    if (!(await approve(`Remove ${target.location}`))) return;

    // An array element is removed by writing its array back without it; see `arrayWithoutItem`.
    const shortened = target.arrayElement ? arrayWithoutItem(document, target.location) : null;
    const changeId = crypto.randomUUID();

    const removal = shortened
      ? mongoApiService.updateField(
          connectionId,
          database,
          collection,
          { id: document._id, path: shortened.location, expected: shortened.before, value: shortened.after },
          changeId,
        )
      : mongoApiService.removeField(
          connectionId,
          database,
          collection,
          { id: document._id, path: target.location, expected: target.value },
          changeId,
        );

    noticing(removal)
      .then((updated) => {
        replaceDocument(target.documentIndex, updated);
        changed(changeId, `Removed ${target.location}`);
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to remove it")));
  };

  const handleReplaceDocument = async (documentIndex: number, edited: { [key: string]: EJson }) => {
    const document = page?.documents[documentIndex];
    if (!document) return;
    if (!(await approve("Replace a whole document"))) return;

    const changeId = crypto.randomUUID();
    const updated = await noticing(
      mongoApiService.replaceDocument(connectionId, database, collection, document, edited, changeId),
    );

    replaceDocument(documentIndex, updated);
    setEditingDocument(null);
    changed(changeId, "Edited the document");
  };

  const handleRenameField = async (target: ValueTarget, name: string, expected: EJson) => {
    const document = page?.documents[target.documentIndex];
    if (!document) return;
    if (!(await approve(`Rename ${target.location} to ${name}`))) return;

    const changeId = crypto.randomUUID();
    const updated = await noticing(
      mongoApiService.renameField(
        connectionId,
        database,
        collection,
        { id: document._id, path: target.location, name, expected },
        changeId,
      ),
    );

    replaceDocument(target.documentIndex, updated);
    setRenameTarget(null);
    changed(changeId, `Renamed ${target.location} to ${name}`);
  };

  // Renaming a field in every document of the filter, or of the collection; see `bulk.rs`.
  const renameAction = (target: ValueTarget, name: string): BulkAction => {
    const cut = target.field.lastIndexOf(".");
    return { kind: "renameField", path: target.field, to: cut < 0 ? name : `${target.field.slice(0, cut + 1)}${name}` };
  };

  const renameMany = (target: ValueTarget) => ({
    filtered: query.filter !== "",
    count: async (scope: "filter" | "all") => {
      // The count doesn't depend on the new name; any other name does.
      const action = renameAction(target, `${target.field.split(".").pop()}_renamed`);
      const preview = await mongoApiService.previewBulkChange(
        connectionId,
        database,
        collection,
        scope === "filter" ? query.filter : "",
        action,
      );
      return preview.matched;
    },
    apply: async (scope: "filter" | "all", name: string, count: number) => {
      if (!(await approve(`Rename ${target.field} to ${name} in ${count} documents`))) return;

      const action = renameAction(target, name);
      const changeId = crypto.randomUUID();
      const result = await mongoApiService.bulkChange(
        connectionId,
        database,
        collection,
        scope === "filter" ? query.filter : "",
        action,
        changeId,
      );

      setRenameTarget(null);
      reload();
      if (result.undoable) changed(changeId, `Renamed ${target.field} to ${name} in ${result.modified} documents`);
      else announceChange(ref, source);
    },
  });

  const handleAddField = async (target: DocumentTarget, path: string, value: EJson) => {
    const document = page?.documents[target.documentIndex];
    if (!document) return;
    if (!(await approve(`Add ${path}`))) return;

    const changeId = crypto.randomUUID();
    const updated = await noticing(
      mongoApiService.addField(connectionId, database, collection, { id: document._id, path, value }, changeId),
    );

    replaceDocument(target.documentIndex, updated);
    setAddFieldTarget(null);
    changed(changeId, `Added ${path}`);
  };

  const handleInsert = async (document: { [key: string]: EJson }, duplicate = false) => {
    if (!(await approve(duplicate ? "Duplicate a document" : "Insert a document"))) return;

    const label = duplicate ? "Duplicated a document" : "Inserted a document";
    const changeId = crypto.randomUUID();
    const inserted = await noticing(mongoApiService.insertDocument(connectionId, database, collection, document, changeId));

    // Shown first so it is visible right away, wherever the current sort would place it.
    setPage(
      (current) =>
        current && {
          documents: [inserted, ...current.documents],
          total: current.total === null ? null : current.total + 1,
        },
    );
    setFields((known) => mergeSchema(known, [inserted]));
    setError(null);
    setInserting(false);
    scroller.current?.scrollTo({ top: 0 });
    changed(changeId, label);
  };

  const handleDuplicate = (documentIndex: number) => {
    const document = page?.documents[documentIndex];
    if (!document) return;

    handleInsert(withoutId(document), true).catch((cause) =>
      setError(errorMessage(cause, "Failed to duplicate the document")),
    );
  };

  const handleDelete = async (documentIndex: number) => {
    const document = page?.documents[documentIndex];
    if (!document) return;
    if (!(await approve("Delete a document"))) return;

    const changeId = crypto.randomUUID();

    mongoApiService
      .deleteDocument(connectionId, database, collection, document._id, changeId)
      .then(() => {
        changed(changeId, "Deleted a document");
        setPage(
          (current) =>
            current && {
              documents: current.documents.filter((other) => other !== document),
              total: current.total === null ? null : Math.max(current.total - 1, 0),
            },
        );
        setError(null);
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to delete the document")));
  };

  const handleCopyDocument = (documentIndex: number) => {
    const document = page?.documents[documentIndex];
    if (!document) return;

    void navigator.clipboard.writeText(JSON.stringify(document, null, 2)).catch(() => {
      // Clipboard access can be denied; nothing useful to do about it here.
    });
  };

  const handleApplyStored = (state: FilterState) => {
    setJsonMode(false);
    applyBuilder(toConditions(state), state.match, state.sort);
  };

  // A saved filter that asks for values is applied once they are given.
  const requestFilter = (state: FilterState, name?: string) => {
    if (hasAsks(state)) setAsking({ state, name: name ?? null });
    else handleApplyStored(state);
  };
  const requestFilterRef = useRef(requestFilter);
  requestFilterRef.current = requestFilter;

  // Requests arriving after the tab is open; the one it was opened with is already applied.
  const appliedRequest = useRef(filterRequest?.nonce);

  useEffect(() => {
    if (!filterRequest || filterRequest.nonce === appliedRequest.current) return;

    appliedRequest.current = filterRequest.nonce;
    requestFilterRef.current(filterRequest.state);
  }, [filterRequest]);

  // Starts empty: a view opened for a query from the history applies it as soon as it mounts.
  const appliedJson = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!jsonRequest || jsonRequest.nonce === appliedJson.current) return;
    appliedJson.current = jsonRequest.nonce;
    setFilterDraft(jsonRequest.filter);
    setSortDraft(jsonRequest.sort);
    setJsonMode(true);
    setQuery((current) => ({ ...current, filter: jsonRequest.filter, sort: jsonRequest.sort, skip: 0 }));
  }, [jsonRequest]);

  const handleEditJson = () => {
    // Start from what the chips produce, so JSON mode refines the current filter.
    setFilterDraft(query.filter);
    setSortDraft(query.sort);
    setJsonMode(true);
  };

  const handleJsonSubmit = (event: FormEvent) => {
    event.preventDefault();
    setQuery({ ...query, filter: filterDraft.trim(), sort: sortDraft.trim(), skip: 0 });
  };

  const handleLeaveJson = () => {
    setJsonMode(false);
    applyBuilder(conditions, match, sort);
  };

  useEffect(() => {
    setColumnLayout(loadLayout(connectionId, database, collection));
  }, [connectionId, database, collection]);

  const handleColumnLayout = (next: ColumnLayout) => {
    setColumnLayout(next);
    saveLayout(connectionId, database, collection, next);
  };

  // What the document menu offers for comparing the document at `index` with another.
  const compareActions = (index: number) => {
    const document = page?.documents[index];
    if (!compare || document?._id === undefined) return undefined;

    const side: CompareSide = { connectionId, database, collection, id: document._id, snapshot: document };
    const marked = compare.marked;
    const isMarked = marked !== null && sameSide(marked, side);
    const markedPlace =
      marked === null
        ? undefined
        : marked.connectionId === connectionId && marked.database === database
          ? marked.collection
          : `${connectionName(workspace, marked.connectionId)} · ${marked.database}.${marked.collection}`;

    return {
      isMarked,
      onToggleMark: () => compare.mark(isMarked ? null : side),
      markedPlace,
      onCompareWithMarked: marked && !isMarked ? () => setComparing({ left: marked, right: side }) : undefined,
      onCompareElsewhere: () => setPlacing(side),
    };
  };

  const handleView = (next: ViewMode) => {
    setView(next);
    writeStored(VIEW_KEY, next);
  };

  const shown = page?.documents.length ?? 0;
  const detailsIndex =
    details && page ? page.documents.findIndex((document, index) => documentKey(document, index) === details.key) : -1;
  const showDetails = view === "table" && details !== null && detailsIndex >= 0;
  const toggleDetails = () => {
    if (details) setDetails(null);
    else if (page && page.documents.length > 0) setDetails({ key: documentKey(page.documents[0], 0), location: null });
  };
  const total = page?.total ?? null;
  const hasPrevious = pageSkip > 0;
  const hasNext = total !== null ? pageSkip + shown < total : shown === query.limit;
  const range =
    shown === 0
      ? "No documents"
      : `${(pageSkip + 1).toLocaleString(LOCALE)}–${(pageSkip + shown).toLocaleString(LOCALE)}` +
        (total !== null ? ` of ${total.toLocaleString(LOCALE)}` : "");
  // When the page shown was read, for the status bar.
  const [readAt, setReadAt] = useState(0);
  useEffect(() => setReadAt(Date.now()), [page]);
  useReportTabStatus(page && onScreen ? { shown: range, readAt } : null);

  // Compiled again, so that dates in words such as "in the last hour" count from now.
  const refresh = () =>
    setQuery({ ...query, filter: jsonMode ? query.filter : compileFilter(conditions, match, fieldsRef.current) });
  const copyDocuments = () =>
    openCopy(query.filter ? { kind: "filter", filter: query.filter, count: page?.total ?? null } : { kind: "collection" });

  // Deletes the document of the focused value, row or card; like the menu's Delete, it can be undone.
  const handleDeleteKey = (documentIndex: number) => {
    if (!readOnly && canModify(documentIndex)) void handleDelete(documentIndex);
  };

  const command = (id: string, label: string, icon: ReactNode, run: () => void, extra?: Partial<TabCommand>) => ({
    id,
    label,
    icon,
    run,
    section: "documents",
    ...extra,
  });
  const density = useDensity();
  useTabCommands("documents", [
    ...(readOnly
      ? []
      : [
          command("insert", "Insert a document", <Plus />, () => setInserting(true), { keywords: "new add" }),
          command("import", "Import documents from a file…", <Upload />, () => openImport(), {
            keywords: "json csv load",
          }),
        ]),
    command("export", "Export documents to a file…", <Download />, () => openExport(), {
      keywords: "json csv save",
    }),
    ...(readOnly
      ? []
      : [
          command("changeMany", "Update many documents…", <Replace />, () => setChangingAll(true), {
            keywords: "bulk set rename remove convert field",
          }),
        ]),
    command("copy", "Copy documents to another collection…", <CopyPlus />, copyDocuments),
    command("sync", "Compare and sync with another collection…", <ArrowLeftRight />, () => openSync()),
    command("quality", "Check data quality…", <ShieldCheck />, () => setCheckingQuality(true), {
      keywords: "missing empty null mixed duplicate",
    }),
    command("distribution", "Value distribution…", <BarChartHorizontal />, () => setDistributionOf("")),
    command("code", "Show the query as code…", <Code />, () => setCoding(true), {
      keywords: "node python java c# driver",
    }),
    command("search", "Search all fields", <Search />, () => {
      const input =
        root.current?.querySelector<HTMLInputElement>("[data-search-all]") ??
        root.current?.querySelector<HTMLInputElement>("form input");
      input?.focus();
      input?.select();
    }, { shortcut: "Ctrl+F", keywords: "find" }),
    ...(jsonMode ? [] : [command("json", "Edit the filter as JSON", <Braces />, handleEditJson)]),
    command("refresh", "Refresh the documents", <RefreshCw />, refresh, { shortcut: "F5", keywords: "reload" }),
    view === "list"
      ? command("view", "Show as a table", <Table2 />, () => handleView("table"))
      : command("view", "Show as a list", <List />, () => handleView("list")),
    density === "compact"
      ? command("density", "Show the list with more room", <List />, () => setDensity("comfortable"), {
          keywords: "comfortable spacing density",
        })
      : command("density", "Show the list compact", <List />, () => setDensity("compact"), {
          keywords: "dense spacing density smaller",
        }),
  ]);

  // Windows of jobs that go on when closed or when the tab closes. They work on what is on screen now: the
  // applied query, not a filter still being typed.
  const openImport = () =>
    openDialog((close) => (
      <ImportDocumentsDialog
        connectionId={connectionId}
        database={database}
        collection={collection}
        confirmWrites={confirmWrites}
        onClose={close}
      />
    ));
  const openSync = () =>
    openDialog((close) => (
      <SyncDialog
        connectionId={connectionId}
        database={database}
        collection={collection}
        filter={query.filter}
        fields={columnFields(fields)}
        onClose={close}
      />
    ));
  const openCopy = (scope: CopyScope) =>
    openDialog((close) => (
      <CopyDocumentsDialog
        connectionId={connectionId}
        database={database}
        collection={collection}
        scope={scope}
        onClose={close}
      />
    ));
  const openExport = () => {
    const description =
      !query.filter && !query.sort
        ? null
        : jsonMode
          ? [query.filter, query.sort && `sorted by ${query.sort}`].filter(Boolean).join(", ")
          : describeState(toState(conditions, match, sort));
    const total = page?.total ?? null;
    openDialog((close) => (
      <ExportDocumentsDialog
        connectionId={connectionId}
        database={database}
        collection={collection}
        filter={query.filter}
        sort={query.sort}
        description={description}
        total={total}
        onClose={close}
      />
    ));
  };

  return (
    <div ref={root} className="relative flex min-h-0 flex-1 flex-col">
      {/* The filter and the results bar share a row when the window is wide enough for both. */}
      <div className="flex shrink-0 flex-wrap border-b">
      {jsonMode ? (
        <form onSubmit={handleJsonSubmit} className="flex min-w-0 grow basis-[560px] items-center gap-2 p-2">
          <Input
            aria-label="Filter"
            value={filterDraft}
            onChange={(event) => setFilterDraft(event.target.value)}
            placeholder='Filter, e.g. { "status": "active" }'
            spellCheck={false}
            className="min-w-0 flex-1 font-mono text-xs"
          />
          <Input
            aria-label="Sort"
            value={sortDraft}
            onChange={(event) => setSortDraft(event.target.value)}
            placeholder='Sort, e.g. { "_id": -1 }'
            spellCheck={false}
            className="w-56 shrink-0 font-mono text-xs"
          />
          <Button type="submit" variant="primary">
            Find
          </Button>
          <Button variant="ghost" title="Return to the visual filter" onClick={handleLeaveJson}>
            Back to filters
          </Button>
        </form>
      ) : (
        <FilterBar
          fields={fields}
          conditions={conditions}
          match={match}
          sort={sort}
          onConditionsChange={(next) => applyBuilder(next, match, sort)}
          onMatchChange={(next) => applyBuilder(conditions, next, sort)}
          onSortChange={(next) => applyBuilder(conditions, match, next)}
          onClear={() => applyBuilder([], match, null)}
          onApply={applyBuilder}
          onEditJson={handleEditJson}
          suggestValues={suggestValues}
          actions={
            <SavedFiltersMenu
              filters={stored ?? EMPTY_FILTERS}
              current={conditions.length > 0 || sort ? toState(conditions, match, sort) : null}
              error={storedError}
              onApply={requestFilter}
              onSave={(name, state) => stored && persist({ ...stored, saved: saveFilter(stored.saved, name, state) })}
              onExport={() => setExportingFilters(true)}
              onImport={() => setImportingFilters(true)}
              onDelete={(id) =>
                stored && persist({ ...stored, saved: stored.saved.filter((filter) => filter.id !== id) })
              }
            />
          }
        />
      )}

      {/* Beside the filter only when it has room for every button with its label (920 px); else on a row of its own.
          Its line on top shows only then: beside the filter, the line falls on the row above's. */}
      <div className="@container flex min-h-8 grow basis-[920px] items-center gap-1 bg-panel pr-1.5 pl-3 text-xs text-muted shadow-[0_-1px_0_var(--border)] select-none">
        <span className="shrink-0 whitespace-nowrap">{page ? range : loading ? "Loading…" : "No results"}</span>
        {loading && <LoaderCircle className="ml-1 size-3.5 animate-spin text-subtle" />}
        {plan && <PlanBadge plan={plan} onClick={() => setExplaining(true)} />}
        <div className="flex-1" />

        {!readOnly && (
          <button
            type="button"
            title="Add a new document to this collection"
            onClick={() => setInserting(true)}
            className={cn(toolClass, "text-accent hover:text-accent")}
          >
            <Plus className="size-3.5" />
            <span className={toolLabel}>Insert</span>
          </button>
        )}

        {!readOnly && (
          <button
            type="button"
            title="Load the records of a JSON or CSV file into this collection"
            onClick={() => openImport()}
            className={toolClass}
          >
            <Upload className="size-3.5" />
            <span className={toolLabel}>Import…</span>
          </button>
        )}

        <button
          type="button"
          title="Export every document matching the current filter to a JSON or CSV file"
          onClick={() => openExport()}
          className={toolClass}
        >
          <Download className="size-3.5" />
          <span className={toolLabel}>Export…</span>
        </button>

        <MoreActionsMenu
          onChangeMany={readOnly ? undefined : () => setChangingAll(true)}
          onCopy={copyDocuments}
          onSync={() => openSync()}
          onQuality={() => setCheckingQuality(true)}
          onDistribution={() => setDistributionOf("")}
          onCode={() => setCoding(true)}
        />

        <div className="h-4 @min-[62rem]:mr-2 w-px shrink-0 bg-line" />

        {view === "table" && page && (
          <ColumnsMenu
            documents={page.documents}
            fields={fields}
            layout={columnLayout}
            onLayoutChange={handleColumnLayout}
          />
        )}

        {view === "table" && (
          <button
            type="button"
            title="Show the selected document whole beside the table, its objects and arrays included"
            aria-pressed={showDetails}
            onClick={toggleDetails}
            className={cn(toolClass, showDetails && "bg-selected text-fg")}
          >
            <PanelRight className="size-3.5" />
            <span className={toolLabel}>Details</span>
          </button>
        )}

        {view === "table" && (
          <button
            type="button"
            title="Show long values on several lines instead of cutting them"
            aria-pressed={wrapValues}
            onClick={() => {
              setWrapValues(!wrapValues);
              writeStored(WRAP_KEY, String(!wrapValues));
            }}
            className={cn(toolClass, wrapValues && "bg-selected text-fg")}
          >
            <WrapText className="size-3.5" />
            <span className={toolLabel}>Wrap</span>
          </button>
        )}

        <div className="flex shrink-0 rounded border @min-[62rem]:mr-2">
          {(["list", "table"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              title={mode === "list" ? "List view" : "Table view"}
              aria-label={mode === "list" ? "List view" : "Table view"}
              aria-pressed={view === mode}
              onClick={() => handleView(mode)}
              className={cn(
                "flex size-6 items-center justify-center [&_svg]:size-3.5",
                view === mode ? "bg-selected text-fg" : "hover:bg-hover hover:text-fg",
              )}
            >
              {mode === "list" ? <List /> : <Table2 />}
            </button>
          ))}
        </div>

        <select
          aria-label="Documents per page"
          value={query.limit}
          onChange={(event) => setQuery({ ...query, limit: Number(event.target.value), skip: 0 })}
          className="h-6 shrink-0 rounded border bg-app px-1 text-xs text-fg"
        >
          {PAGE_SIZES.map((size) => (
            <option key={size} value={size}>
              {size} / page
            </option>
          ))}
        </select>
        <IconButton
          label="Previous page"
          disabled={!hasPrevious || loading}
          onClick={() => setQuery({ ...query, skip: Math.max(pageSkip - query.limit, 0) })}
        >
          <ChevronLeft />
        </IconButton>
        <IconButton
          label="Next page"
          disabled={!hasNext || loading}
          onClick={() => setQuery({ ...query, skip: pageSkip + query.limit })}
        >
          <ChevronRight />
        </IconButton>
        <IconButton label="Refresh (F5)" disabled={loading} onClick={refresh}>
          <RefreshCw />
        </IconButton>
      </div>
      </div>

      <MarkedBar connectionId={connectionId} database={database} collection={collection} />

      {error && (
        <p role="alert" className="shrink-0 border-b bg-danger/10 px-3 py-2 font-mono text-xs break-words text-danger">
          {error}
        </p>
      )}

      {duplicate && (
        <DuplicateNotice
          duplicate={duplicate}
          onDismiss={() => setDuplicate(null)}
          onShow={(filter) => {
            setDuplicate(null);
            setJsonMode(false);
            applyBuilder(toConditions(filter), filter.match, filter.sort);
          }}
        />
      )}

      <div
        className="flex min-h-0 flex-1"
        onKeyDown={(event) => {
          if (event.key !== "Delete" || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
          const target = event.target as HTMLElement;
          // Inside an editor, Delete edits the text.
          if (target.closest("input, textarea, select, [contenteditable=true], form")) return;
          const row = target.closest<HTMLElement>("[data-document-index]");
          if (!row) return;
          event.preventDefault();
          handleDeleteKey(Number(row.dataset.documentIndex));
        }}
      >
      <div ref={scroller} className={cn("min-h-0 min-w-0 flex-1 overflow-auto", loading && "opacity-60")}>
        {page && shown === 0 && !loading && (
          <p className="p-6 text-center text-muted">
            {query.filter ? "No documents match this filter." : "This collection is empty."}
          </p>
        )}
        {page && shown > 0 && (
          <DocumentActionsContext.Provider value={actions}>
            {view === "list" ? <DocumentList documents={page.documents} /> : (
              <DocumentTable
                documents={page.documents}
                fields={fields}
                layout={columnLayout}
                onLayoutChange={handleColumnLayout}
                wrap={wrapValues}
                detailsKey={showDetails ? details?.key : null}
                profiles={profilesShown ? profiles : null}
                onColumnsShown={profileColumns}
                onPickProfile={(column, pick) =>
                  pick.kind === "value"
                    ? handleValueFilter(column, "eq", pick.value)
                    : handleAddConditions([
                        { field: column, operator: "gte", value: pick.from },
                        { field: column, operator: pick.last ? "lte" : "lt", value: pick.to },
                      ])
                }
                onSelectCell={(index, column, composite) => {
                  // An object or an array opens the details; with them open, they follow the selection.
                  if (!details && !composite) return;
                  setDetails({ key: documentKey(page.documents[index], index), location: composite ? column : null });
                }}
              />
            )}
          </DocumentActionsContext.Provider>
        )}
      </div>

      {showDetails && page && details && (
        <aside
          aria-label="Document details"
          className="flex w-[560px] max-w-[55%] shrink-0 flex-col border-l bg-app"
          onKeyDown={(event) => {
            // The editor uses Escape to cancel itself first.
            if (event.key === "Escape" && !event.defaultPrevented) setDetails(null);
          }}
        >
          <div className="flex h-8 shrink-0 items-center gap-2 border-b pr-1 pl-3 text-xs">
            <span className="font-medium">Document {(pageSkip + detailsIndex + 1).toLocaleString(LOCALE)}</span>
            <span className="text-subtle">click a row to show another</span>
            <IconButton label="Close the details" className="ml-auto" onClick={() => setDetails(null)}>
              <X />
            </IconButton>
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-2">
            <DocumentActionsContext.Provider value={actions}>
              <OpenLocationContext.Provider value={details.location}>
                <DocumentCard
                  key={`${details.key}:${details.location}`}
                  document={page.documents[detailsIndex]}
                  index={detailsIndex}
                />
              </OpenLocationContext.Provider>
            </DocumentActionsContext.Provider>
          </div>
        </aside>
      )}
      </div>

      {valueTarget && (
        <ValueMenu
          key={`${valueTarget.documentIndex}:${valueTarget.location}`}
          target={valueTarget}
          onClose={() => setValueTarget(null)}
          onEdit={canEdit(valueTarget) ? () => setEditTarget(valueTarget) : undefined}
          onAddInside={canAddInside(valueTarget) ? () => setEditTarget({ ...valueTarget, append: true }) : undefined}
          onInsertBeside={
            canModify(valueTarget.documentIndex)
              ? (position) =>
                  startEditingRef.current(valueTarget.documentIndex, { location: valueTarget.location, position })
              : undefined
          }
          onRename={canRename(valueTarget) ? () => setRenameTarget(valueTarget) : undefined}
          onRemove={canRemove(valueTarget) ? () => handleRemoveField(valueTarget) : undefined}
          onFilter={handleValueFilter}
          onSort={handleValueSort}
          onDistribution={setDistributionOf}
          onFollow={onOpenCollection && canFollow(valueTarget.value, valueTarget.location) ? () => followRef.current(valueTarget) : undefined}
          onFindReferrers={onOpenCollection && valueTarget.location === "_id" ? () => setReferrersOf(valueTarget.value) : undefined}
          onView={() => setViewing({ field: valueTarget.location, value: valueTarget.value })}
        />
      )}
      {historyOf !== null && (
        <TimeMachineDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          documentId={historyOf}
          locked={locked}
          confirmWrites={confirmWrites}
          onRestored={(changeId) => {
            changed(changeId, "Restored an earlier version");
            reload();
          }}
          onClose={() => setHistoryOf(null)}
        />
      )}
      {documentTarget && (
        <DocumentMenu
          key={documentTarget.documentIndex}
          target={documentTarget}
          canModify={canModify(documentTarget.documentIndex)}
          onClose={() => setDocumentTarget(null)}
          onEditInPlace={() => startEditingRef.current(documentTarget.documentIndex)}
          onEdit={() => setEditingDocument(documentTarget.documentIndex)}
          onAddField={() => setAddFieldTarget(documentTarget)}
          onDuplicate={() => handleDuplicate(documentTarget.documentIndex)}
          onCopy={() => handleCopyDocument(documentTarget.documentIndex)}
          onDelete={() => handleDelete(documentTarget.documentIndex)}
          onFindReferrers={
            onOpenCollection && page?.documents[documentTarget.documentIndex]?._id !== undefined
              ? () => setReferrersOf(page.documents[documentTarget.documentIndex]._id)
              : undefined
          }
          compare={compareActions(documentTarget.documentIndex)}
          onCopyTo={
            page?.documents[documentTarget.documentIndex]?._id !== undefined
              ? () => openCopy({ kind: "document", id: page.documents[documentTarget.documentIndex]._id })
              : undefined
          }
          onHistory={
            !readOnly && page?.documents[documentTarget.documentIndex]?._id !== undefined
              ? () => setHistoryOf(page.documents[documentTarget.documentIndex]._id)
              : undefined
          }
        />
      )}
      {addFieldTarget && page?.documents[addFieldTarget.documentIndex] && (
        <FieldAdder
          key={addFieldTarget.documentIndex}
          element={addFieldTarget.element}
          document={page.documents[addFieldTarget.documentIndex]}
          onClose={() => setAddFieldTarget(null)}
          onSave={(path, value) => handleAddField(addFieldTarget, path, value)}
        />
      )}
      {comparing && (
        <CompareDialog left={comparing.left} right={comparing.right} onClose={() => setComparing(null)} />
      )}
      {placing && (
        <ComparePlaceDialog
          side={placing}
          onClose={() => setPlacing(null)}
          onCompare={(other) => {
            setPlacing(null);
            setComparing({ left: placing, right: other });
          }}
        />
      )}
      {referrersOf !== null && onOpenCollection && (
        <ReferrersDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          id={referrersOf}
          onOpen={onOpenCollection}
          onClose={() => setReferrersOf(null)}
        />
      )}
      {referenceChoice && onOpenCollection && (
        <Dialog
          open
          onClose={() => setReferenceChoice(null)}
          title="Open which document?"
          description={`Several collections of ${database} have a document with this _id.`}
        >
          <div className="flex flex-wrap gap-2 px-5 py-4">
            {referenceChoice.collections.map((name) => (
              <Button
                key={name}
                onClick={() => {
                  onOpenCollection(name, filterOn("_id", referenceChoice.value));
                  setReferenceChoice(null);
                }}
              >
                {name}
              </Button>
            ))}
          </div>
        </Dialog>
      )}
      {changingAll && (
        <BulkChangeDialog
          collection={collection}
          fields={fields}
          // What is on screen right now: the applied filter, not one still being typed.
          filter={query.filter}
          filterDescription={!query.filter ? null : jsonMode ? query.filter : describeState(toState(conditions, match, null))}
          approve={approve}
          preview={(filter, action) => mongoApiService.previewBulkChange(connectionId, database, collection, filter, action)}
          apply={async (filter, action, label) => {
            const changeId = crypto.randomUUID();
            const result = await mongoApiService.bulkChange(connectionId, database, collection, filter, action, changeId);

            reload();
            if (result.undoable) changed(changeId, `${label} in ${result.modified} documents`);
            else announceChange(ref, source);
            return result;
          }}
          onClose={() => setChangingAll(false)}
        />
      )}
      {asking && (
        <FilterParametersDialog
          state={asking.state}
          name={asking.name}
          onApply={handleApplyStored}
          onClose={() => setAsking(null)}
        />
      )}
      {explaining && (
        <QueryPlanDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          filter={query.filter}
          sort={query.sort}
          limit={query.limit}
          cannotCreate={
            viewOnly
              ? "A view has no indexes of its own."
              : locked
                ? "Writes are locked on this production connection."
                : null
          }
          onCreateIndex={(keys) => {
            setExplaining(false);
            setIndexKeys(keys);
          }}
          onClose={() => setExplaining(false)}
        />
      )}
      {indexKeys && (
        <CreateIndexDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          initialKeys={indexKeys}
          onCreate={handleCreateIndex}
          onClose={() => setIndexKeys(null)}
        />
      )}
      {checkingQuality && (
        <DataQualityDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          // What is on screen right now: the applied filter, not one still being typed.
          filter={query.filter}
          fields={columnFields(fields)}
          onFilter={handleAddConditions}
          onDistribution={setDistributionOf}
          onClose={() => setCheckingQuality(false)}
        />
      )}
      {viewing && <LongValueDialog field={viewing.field} value={viewing.value} onClose={() => setViewing(null)} />}
      {coding && (
        <CodeDialog
          query={{
            kind: "find",
            database,
            collection,
            filter: readQueryPart(query.filter) ?? {},
            projection: null,
            sort: readQueryPart(query.sort),
            skip: null,
            limit: null,
          }}
          onClose={() => setCoding(false)}
        />
      )}
      {exportingFilters && (
        <ExportFiltersDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          onClose={() => setExportingFilters(false)}
        />
      )}
      {importingFilters && (
        <ImportFiltersDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          onClose={() => setImportingFilters(false)}
        />
      )}
      {distributionOf !== null && (
        <FieldDistributionDialog
          connectionId={connectionId}
          database={database}
          collection={collection}
          // What is on screen right now: the applied filter, not one still being typed.
          filter={query.filter}
          fields={fields}
          initialField={distributionOf || null}
          onFilter={handleValueFilter}
          onClose={() => setDistributionOf(null)}
        />
      )}
      {inserting && (
        <InsertDocumentDialog
          collection={collection}
          fields={fields}
          onClose={() => setInserting(false)}
          onInsert={(document) => handleInsert(document)}
        />
      )}
      {editingDocument !== null && page?.documents[editingDocument] && (
        <DocumentEditorDialog
          editing
          collection={collection}
          initial={page.documents[editingDocument]}
          onClose={() => setEditingDocument(null)}
          onSave={(edited) => handleReplaceDocument(editingDocument, edited)}
        />
      )}
      {confirmDialog}
      {undoOffer && (
        <div
          role="status"
          className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-lg border bg-panel py-1 pr-1 pl-3 text-xs shadow-lg"
        >
          <span className="mr-2 max-w-72 truncate font-mono">{undoOffer.label}</span>
          <Button variant="ghost" className="h-7 px-2 text-xs" disabled={undoing} onClick={() => void undo(undoOffer)}>
            <Undo2 className="size-3.5" />
            {undoing ? "Undoing…" : "Undo"}
            <span className="text-subtle">Ctrl Z</span>
          </Button>
          <IconButton label="Dismiss" className="size-7" onClick={() => setUndoOffer(null)}>
            <X />
          </IconButton>
        </div>
      )}
      {notice && !undoOffer && !redoOffer && (
        <div
          role="status"
          className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-lg border bg-panel py-1 pr-1 pl-3 text-xs shadow-lg"
        >
          <CircleCheck className="size-3.5 shrink-0 text-accent" />
          <span className="mr-2 ml-1">{notice}</span>
          <IconButton label="Dismiss" className="size-7" onClick={() => setNotice(null)}>
            <X />
          </IconButton>
        </div>
      )}
      {redoOffer && !undoOffer && (
        <div
          role="status"
          className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-lg border bg-panel py-1 pr-1 pl-3 text-xs shadow-lg"
        >
          <span className="mr-2 max-w-72 truncate">
            Undone: <span className="font-mono">{redoOffer.label}</span>
          </span>
          <Button variant="ghost" className="h-7 px-2 text-xs" disabled={undoing} onClick={() => void redo(redoOffer)}>
            <Redo2 className="size-3.5" />
            {undoing ? "Redoing…" : "Redo"}
            <span className="text-subtle">Ctrl Y</span>
          </Button>
          <IconButton label="Dismiss" className="size-7" onClick={() => setRedoOffer(null)}>
            <X />
          </IconButton>
        </div>
      )}
      {renameTarget && page?.documents[renameTarget.documentIndex] && (
        <FieldRenamer
          key={`${renameTarget.documentIndex}:${renameTarget.location}`}
          target={renameTarget}
          document={page.documents[renameTarget.documentIndex]}
          onClose={() => setRenameTarget(null)}
          onSave={(name, expected) => handleRenameField(renameTarget, name, expected)}
          loadCurrent={loadCurrentValue(renameTarget)}
          many={renameMany(renameTarget)}
        />
      )}
      {editTarget && (
        <ValueEditor
          key={`${editTarget.documentIndex}:${editTarget.location}`}
          target={editTarget}
          initialType={editTypeOf(editTarget.value) ?? "String"}
          append={editTarget.append}
          onClose={() => setEditTarget(null)}
          onSave={(value, expected) => handleSaveValue(editTarget, value, expected)}
          loadCurrent={loadCurrentValue(editTarget)}
        />
      )}
    </div>
  );
}
