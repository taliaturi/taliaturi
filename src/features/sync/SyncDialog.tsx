import { ArrowLeftRight, CircleAlert, CircleCheck, GitCompareArrows, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { connectionName, useWorkspace } from "../../app/workspace";
import { Button } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { announceChange } from "../../lib/collectionEvents";
import { cn } from "../../lib/cn";
import { errorMessage, LOCALE } from "../../lib/format";
import {
  mongoApiService,
  type SyncActions,
  type SyncProgress,
  type SyncReport,
  type SyncSample,
} from "../../services/mongoApiService";
import { CompareDialog } from "../compare/CompareDialog";
import type { CompareSide } from "../compare/compareContext";
import { ChipValue } from "../documents/FilterBar";
import { describeProgress, fieldList, plural, type Place } from "./sync";
import { useUnsavedWork } from "../../app/unsaved";
import { useJob } from "../activity/jobs";

const selectClass =
  "h-8 w-full min-w-0 rounded-md border bg-app px-2 text-[13px] text-fg focus-visible:border-accent focus-visible:outline-none";

type Names = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; items: string[] };

type Phase =
  | { kind: "choosing" }
  | { kind: "running"; applying: boolean; progress: SyncProgress | null; cancelling: boolean }
  // `recompared`: after a sync, the counts and samples are those of a comparison made again since.
  | { kind: "done"; report: SyncReport; recompared?: boolean };

interface SyncDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  // The filter applied on screen, in Extended JSON; empty when there is none.
  filter: string;
  // Paths of the fields known for the collection, offered for pairing and ignoring.
  fields: string[];
  onClose: () => void;
}

// Pairs the documents of this collection with those of another, on any connection, says what differs,
// and makes one like the other in what the user chooses.
export function SyncDialog({ connectionId, database, collection, filter, fields, onClose }: SyncDialogProps) {
  const workspace = useWorkspace();
  const ensureConnected = workspace?.ensureConnected;
  const [confirm, confirmDialog] = useConfirm();
  const here: Place = { connectionId, database, collection };
  const [other, setOther] = useState<Place>({ connectionId, database, collection: "" });
  const [hereIsReference, setHereIsReference] = useState(true);
  const [databases, setDatabases] = useState<Names>({ status: "loading" });
  const [collections, setCollections] = useState<Names>({ status: "loading" });
  const [key, setKey] = useState("_id");
  const [ignore, setIgnore] = useState("");
  const [onlyFiltered, setOnlyFiltered] = useState(filter !== "");
  const [actions, setActions] = useState<SyncActions>({ insert: true, update: true, delete: false });
  const [phase, setPhase] = useState<Phase>({ kind: "choosing" });
  useUnsavedWork(phase.kind === "running" ? "a sync in progress" : null);
  useJob(
    phase.kind === "running"
      ? {
          title: `${phase.applying ? "Sync" : "Comparison"} of ${collection}`,
          detail: phase.progress
            ? `${phase.progress.done.toLocaleString(LOCALE)} of ${phase.progress.total.toLocaleString(LOCALE)} documents`
            : "Starting…",
          share: phase.progress?.total ? phase.progress.done / phase.progress.total : null,
        }
      : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [comparing, setComparing] = useState<{ left: CompareSide; right: CompareSide } | null>(null);
  const operationId = useRef(crypto.randomUUID());

  const source = hereIsReference ? here : other;
  const target = hereIsReference ? other : here;
  const placeName = (place: Place) =>
    `${place.database}.${place.collection}${
      place.connectionId !== connectionId ? ` on ${connectionName(workspace, place.connectionId)}` : ""
    }`;

  useEffect(() => {
    let cancelled = false;
    setDatabases({ status: "loading" });

    void (async () => {
      try {
        if (ensureConnected && !(await ensureConnected(other.connectionId))) throw new Error("Could not connect");
        const items = (await mongoApiService.getDatabases(other.connectionId)).map((info) => info.name);
        if (!cancelled) setDatabases({ status: "ready", items });
      } catch (cause) {
        if (!cancelled) setDatabases({ status: "error", message: errorMessage(cause, "Failed to list the databases") });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [other.connectionId, ensureConnected]);

  useEffect(() => {
    if (databases.status !== "ready" || !databases.items.includes(other.database)) {
      setCollections({ status: "ready", items: [] });
      return;
    }

    let cancelled = false;
    setCollections({ status: "loading" });

    mongoApiService
      .getCollections(other.connectionId, other.database)
      .then(
        (items) =>
          !cancelled &&
          setCollections({
            status: "ready",
            items: items.filter((item) => item.type !== "View").map((item) => item.name),
          }),
      )
      .catch(
        (cause) =>
          !cancelled &&
          setCollections({ status: "error", message: errorMessage(cause, "Failed to list the collections") }),
      );

    return () => {
      cancelled = true;
    };
  }, [databases, other.connectionId, other.database]);

  const isItself =
    other.connectionId === connectionId && other.database === database && other.collection === collection;
  const ready = other.collection !== "" && !isItself;
  const targetIsProduction =
    workspace?.connections.find((connection) => connection.id === target.connectionId)?.environment === "production";

  const run = async (apply: SyncActions | null) => {
    if (apply) {
      const report = phase.kind === "done" ? phase.report : null;
      const deleting = apply.delete && report !== null && report.targetOnly > 0;
      if (targetIsProduction || deleting) {
        const approved = await confirm({
          title: targetIsProduction ? "Change production data?" : "Delete documents?",
          description: `${placeName(target)} becomes like ${placeName(source)}${
            deleting ? `, and ${plural(report.targetOnly, "document")} only it has are deleted` : ""
          }. This can't be undone from the history.`,
          confirmLabel: "Synchronise",
        });
        if (!approved) return;
      }
    }

    setError(null);
    setPhase({ kind: "running", applying: apply !== null, progress: null, cancelling: false });
    operationId.current = crypto.randomUUID();

    const request = (actions: SyncActions | null) =>
      mongoApiService.syncCollections(
        {
          sourceConnectionId: source.connectionId,
          sourceDatabase: source.database,
          sourceCollection: source.collection,
          targetConnectionId: target.connectionId,
          targetDatabase: target.database,
          targetCollection: target.collection,
          filter: onlyFiltered ? filter : "",
          key: fieldList(key),
          ignore: fieldList(ignore),
          apply: actions,
        },
        operationId.current,
        (progress) => setPhase((current) => (current.kind === "running" ? { ...current, progress } : current)),
      );

    try {
      const report = await request(apply);
      if (!apply) {
        setPhase({ kind: "done", report });
        return;
      }
      announceChange(target, operationId.current);
      if (report.cancelled) {
        setPhase({ kind: "done", report });
        return;
      }

      // Compared again, so that what is listed is where the two stand after the sync, under what it did.
      try {
        operationId.current = crypto.randomUUID();
        const now = await request(null);
        const { applied, inserted, updated, deleted, failed, firstFailure } = report;
        setPhase({
          kind: "done",
          report: { ...now, applied, inserted, updated, deleted, failed, firstFailure },
          recompared: true,
        });
      } catch {
        setPhase({ kind: "done", report });
      }
    } catch (cause) {
      setError(errorMessage(cause, "Failed to compare the collections"));
      setPhase({ kind: "choosing" });
    }
  };

  const cancel = () => {
    setPhase((current) => (current.kind === "running" ? { ...current, cancelling: true } : current));
    void mongoApiService.cancelOperation(operationId.current).catch(() => {
      // Already finished.
    });
  };

  const sideOf = (sample: SyncSample, which: "source" | "target"): CompareSide => {
    const place = which === "source" ? source : target;
    return { ...place, id: (which === "source" ? sample.sourceId : sample.targetId) ?? null };
  };

  const changing = phase.kind === "running";

  return (
    <Dialog
      open
      onClose={() => !changing && onClose()}
      wide="full"
      title={`Compare ${collection} with another collection`}
      description="Documents are paired by a key, _id by default, and compared field by field whatever the order of their fields."
    >
      <div className="max-h-[75vh] space-y-4 overflow-y-auto px-5 py-4 text-xs">
        <fieldset disabled={changing} className="space-y-3">
          <div className="grid grid-cols-3 gap-2">
            <div className="space-y-1">
              <Label htmlFor="sync-connection">Connection</Label>
              <select
                id="sync-connection"
                className={selectClass}
                value={other.connectionId}
                onChange={(event) => {
                  setOther({ connectionId: event.target.value, database, collection: "" });
                  setPhase({ kind: "choosing" });
                }}
              >
                {workspace?.connections.map((connection) => (
                  <option key={connection.id} value={connection.id}>
                    {connection.name}
                    {connection.environment === "production" ? " (production)" : ""}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="sync-database">Database</Label>
              <select
                id="sync-database"
                className={selectClass}
                value={other.database}
                onChange={(event) => {
                  setOther({ ...other, database: event.target.value, collection: "" });
                  setPhase({ kind: "choosing" });
                }}
              >
                {databases.status !== "ready" && <option value={other.database}>{other.database}</option>}
                {databases.status === "ready" &&
                  databases.items.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="sync-collection">Collection</Label>
              <select
                id="sync-collection"
                className={selectClass}
                value={other.collection}
                onChange={(event) => {
                  setOther({ ...other, collection: event.target.value });
                  setPhase({ kind: "choosing" });
                }}
              >
                <option value="">{collections.status === "loading" ? "Loading…" : "Choose…"}</option>
                {collections.status === "ready" &&
                  collections.items
                    .filter(
                      (name) =>
                        !(other.connectionId === connectionId && other.database === database && name === collection),
                    )
                    .map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
              </select>
            </div>
          </div>
          {databases.status === "error" && <p className="text-danger">{databases.message}</p>}
          {collections.status === "error" && <p className="text-danger">{collections.message}</p>}

          {ready && (
            <div className="flex items-center gap-2 rounded-md border px-3 py-2">
              <span className="min-w-0 flex-1">
                Reference <span className="font-medium">{placeName(source)}</span>
                <span className="mx-2 text-subtle">→</span>
                changes go to <span className="font-medium">{placeName(target)}</span>
                {targetIsProduction && <span className="ml-2 text-danger">production</span>}
              </span>
              <Button
                variant="ghost"
                className="h-7 px-2 text-xs"
                onClick={() => {
                  setHereIsReference(!hereIsReference);
                  setPhase({ kind: "choosing" });
                }}
              >
                <ArrowLeftRight className="size-3.5" />
                Swap
              </Button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label htmlFor="sync-key">Pair documents by</Label>
              <Input
                id="sync-key"
                list="sync-fields"
                value={key}
                onChange={(event) => setKey(event.target.value)}
                placeholder="_id"
                className="h-8 font-mono text-xs"
              />
              <p className="text-subtle">
                _id, or fields that identify a document on both sides, e.g. sku. Separate several with commas.
              </p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="sync-ignore">Ignore fields</Label>
              <Input
                id="sync-ignore"
                list="sync-fields"
                value={ignore}
                onChange={(event) => setIgnore(event.target.value)}
                placeholder="e.g. updatedAt, meta.syncedAt"
                className="h-8 font-mono text-xs"
              />
              <p className="text-subtle">
                Left out of the comparison; an overwritten document gets them from the reference.
              </p>
            </div>
            <datalist id="sync-fields">
              {fields.map((field) => (
                <option key={field} value={field} />
              ))}
            </datalist>
          </div>

          {filter && (
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={onlyFiltered}
                onChange={(event) => setOnlyFiltered(event.target.checked)}
                className="accent-[var(--accent)]"
              />
              Only the documents matching the current filter, on both sides
              <span className="truncate font-mono text-subtle">{filter}</span>
            </label>
          )}
        </fieldset>

        {phase.kind === "running" && (
          <div className="flex items-center gap-3" role="status">
            <LoaderCircle className="size-4 animate-spin text-muted" />
            <span className="flex-1">
              {phase.cancelling ? "Stopping…" : describeProgress(phase.progress, phase.applying)}
            </span>
            <Button className="h-7 text-xs" disabled={phase.cancelling} onClick={cancel}>
              Cancel
            </Button>
          </div>
        )}

        {phase.kind === "done" && (
          <Report
            report={phase.report}
            recompared={phase.recompared ?? false}
            source={placeName(source)}
            target={placeName(target)}
            actions={actions}
            onActions={setActions}
            onCompare={(sample) => setComparing({ left: sideOf(sample, "source"), right: sideOf(sample, "target") })}
          />
        )}

        {error && <p className="break-words text-danger">{error}</p>}
      </div>

      <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
        <Button variant="ghost" disabled={changing} onClick={onClose}>
          Close
        </Button>
        <Button disabled={!ready || changing} onClick={() => void run(null)}>
          {phase.kind === "done" ? "Compare again" : "Compare"}
        </Button>
        {phase.kind === "done" && !phase.report.cancelled && (
          <Button
            variant="primary"
            disabled={
              changing ||
              !(
                (actions.insert && phase.report.sourceOnly > 0) ||
                (actions.update && phase.report.different > 0) ||
                (actions.delete && phase.report.targetOnly > 0)
              )
            }
            onClick={() => void run(actions)}
          >
            Synchronise
          </Button>
        )}
      </div>
      {comparing && <CompareDialog left={comparing.left} right={comparing.right} onClose={() => setComparing(null)} />}
      {confirmDialog}
    </Dialog>
  );
}

interface ReportProps {
  report: SyncReport;
  recompared: boolean;
  source: string;
  target: string;
  actions: SyncActions;
  onActions: (actions: SyncActions) => void;
  onCompare: (sample: SyncSample) => void;
}

function Report({ report, recompared, source, target, actions, onActions, onCompare }: ReportProps) {
  const tiles = [
    { label: "Identical", count: report.identical, tone: "" },
    { label: `Only in ${source}`, count: report.sourceOnly, tone: "text-warning" },
    { label: "Different", count: report.different, tone: "text-warning" },
    { label: `Only in ${target}`, count: report.targetOnly, tone: "text-muted" },
  ];
  const ambiguous = report.sourceAmbiguous + report.targetAmbiguous;

  return (
    <div className="space-y-3">
      {report.applied && (
        <p className={cn("flex items-start gap-1.5", report.failed > 0 && "text-danger")} role="status">
          {report.failed > 0 ? (
            <CircleAlert className="mt-px size-3.5 shrink-0" />
          ) : (
            <CircleCheck className="mt-px size-3.5 shrink-0 text-accent" />
          )}
          <span>
            {report.cancelled ? "Stopped. Until then: " : ""}
            {plural(report.inserted, "document")} copied, {plural(report.updated, "document")} overwritten,{" "}
            {plural(report.deleted, "document")} deleted.
            {report.failed > 0 &&
              ` ${plural(report.failed, "write")} refused: ${report.firstFailure ?? "no reason given"}.`}{" "}
            {recompared
              ? "Compared again since: below is where they stand now."
              : "What is listed below was found before these changes; compare again to see where they stand."}
          </span>
        </p>
      )}
      {!report.applied && report.cancelled && (
        <p className="text-muted">Stopped before the end: the counts are partial.</p>
      )}

      <p className="text-muted">
        {plural(report.sourceCount, "document")} in {source}, {plural(report.targetCount, "document")} in {target}.
      </p>

      <div className="grid grid-cols-4 gap-2">
        {tiles.map((tile) => (
          <div key={tile.label} className="rounded-md border px-3 py-2">
            <p className={cn("text-lg font-semibold tabular-nums", tile.count > 0 && tile.tone)}>
              {tile.count.toLocaleString(LOCALE)}
            </p>
            <p className="truncate text-muted" title={tile.label}>
              {tile.label}
            </p>
          </div>
        ))}
      </div>

      {ambiguous > 0 && (
        <p className="flex items-start gap-1.5 text-warning">
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          {plural(ambiguous, "document")} can't be paired, as their key is repeated on their side or is inside an array
          ({report.sourceAmbiguous.toLocaleString(LOCALE)} in {source}, {report.targetAmbiguous.toLocaleString(LOCALE)} in {target}
          ). They are left as they are.
        </p>
      )}

      <Samples title={`Only in ${source}`} samples={report.sourceOnlySamples} total={report.sourceOnly} />
      <Samples title="Different" samples={report.differentSamples} total={report.different} onCompare={onCompare} />
      <Samples title={`Only in ${target}`} samples={report.targetOnlySamples} total={report.targetOnly} />

      {(report.sourceOnly > 0 || report.different > 0 || report.targetOnly > 0) && !report.cancelled && (
        <fieldset className="space-y-1.5 rounded-md border px-3 py-2">
          <legend className="px-1 text-muted">
            Make {target} like {source}
          </legend>
          {report.sourceOnly > 0 && (
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={actions.insert}
                onChange={(event) => onActions({ ...actions, insert: event.target.checked })}
                className="accent-[var(--accent)]"
              />
              Copy the {plural(report.sourceOnly, "document")} it lacks
            </label>
          )}
          {report.different > 0 && (
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={actions.update}
                onChange={(event) => onActions({ ...actions, update: event.target.checked })}
                className="accent-[var(--accent)]"
              />
              Overwrite the {plural(report.different, "different document")} with those of the reference
            </label>
          )}
          {report.targetOnly > 0 && (
            <label className="flex cursor-pointer items-center gap-2 text-danger">
              <input
                type="checkbox"
                checked={actions.delete}
                onChange={(event) => onActions({ ...actions, delete: event.target.checked })}
                className="accent-[var(--danger)]"
              />
              Delete the {plural(report.targetOnly, "document")} only it has
            </label>
          )}
        </fieldset>
      )}

      {report.sourceOnly === 0 && report.different === 0 && report.targetOnly === 0 && !report.cancelled && (
        <p className="flex items-center gap-1.5">
          <CircleCheck className="size-4 text-accent" />
          The two collections hold the same documents.
        </p>
      )}
    </div>
  );
}

function Samples({
  title,
  samples,
  total,
  onCompare,
}: {
  title: string;
  samples: SyncSample[];
  total: number;
  onCompare?: (sample: SyncSample) => void;
}) {
  if (samples.length === 0) return null;

  return (
    <details className="rounded-md border">
      <summary className="cursor-pointer px-3 py-1.5 text-muted select-none">
        {title}: {total > samples.length ? `the first ${samples.length} of ${total.toLocaleString(LOCALE)}` : total}
      </summary>
      <ul className="divide-y border-t">
        {samples.map((sample, index) => (
          <li key={index} className="flex items-center gap-3 px-3 py-1">
            <span className="min-w-0 flex-1 truncate font-mono">
              {Object.entries(sample.key).map(([field, value], position) => (
                <span key={field}>
                  {position > 0 && <span className="text-subtle">, </span>}
                  <span className="font-sans text-muted">{field} </span>
                  <ChipValue value={value} />
                </span>
              ))}
            </span>
            {onCompare && (
              <Button variant="ghost" className="h-6 shrink-0 px-2 text-xs" onClick={() => onCompare(sample)}>
                <GitCompareArrows className="size-3.5" />
                Compare
              </Button>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
