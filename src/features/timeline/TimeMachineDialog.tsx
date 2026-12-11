import { CircleDashed, Eye, History, LoaderCircle, Pencil, RotateCcw, Undo2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { timeAgo } from "../../app/HomeScreen";
import { Button } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { cn } from "../../lib/cn";
import { classify, summarize, TONE_CLASS } from "../../lib/ejson";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type EJson } from "../../services/mongoApiService";
import {
  changedPaths,
  eventsOf,
  rebuild,
  restorable,
  type Doc,
  type Origin,
  type State,
  type Step,
  type Timeline,
} from "./timeline";

interface TimeMachineDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  documentId: EJson;
  // Writes are refused on this production connection; restoring then isn't offered.
  locked: boolean;
  // A production connection, where restoring asks first like any change.
  confirmWrites: boolean;
  // After a version was restored, with the id of the change that did it, which can be undone.
  onRestored: (changeId: string) => void;
  onClose: () => void;
}

const short = (value: EJson | undefined) => (value === undefined ? "nothing" : summarize(classify(value)));

const ORIGIN: Record<Origin, { label: string; icon: ReactNode }> = {
  here: { label: "Changed here", icon: <Pencil /> },
  undo: { label: "Undone here", icon: <Undo2 /> },
  redo: { label: "Made again here", icon: <RotateCcw /> },
  elsewhere: { label: "Seen changed by another application", icon: <Eye /> },
};

// What an event did, in a few words.
function describe(step: Step): string {
  switch (step.kind) {
    case "field":
      if (step.before === undefined) return `Added ${step.path}: ${short(step.after)}`;
      if (step.after === undefined) return `Removed ${step.path}`;
      return `${step.path}: ${short(step.before)} → ${short(step.after)}`;
    case "rename":
      return `Renamed ${step.from} to ${step.to}`;
    case "whole": {
      if (step.before === null) return "Inserted";
      if (step.after === null) return "Deleted";
      const fields = step.before && step.after ? changedPaths(step.before, step.after) : [];
      return fields.length > 0 ? `Changed ${fields.join(", ")}` : "Replaced";
    }
    case "seen":
      if (step.operation === "insert") return "Inserted";
      if (step.operation === "delete") return "Deleted";
      if (step.operation === "replace") return "Replaced";
      return `Changed ${[...step.updated, ...step.removed].join(", ") || "it"}`;
  }
}

// A moment of the document's past: now, after an event, or before everything known.
interface Moment {
  key: string;
  title: string;
  at: number | null;
  state: State | undefined;
  origin?: Origin;
  // Changed out of sight right after this moment.
  gapAfter: boolean;
}

function momentsOf(timeline: Timeline): Moment[] {
  const { events, states, gaps } = timeline;
  const moments: Moment[] = [{ key: "now", title: "Now", at: null, state: states[events.length], gapAfter: false }];
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    moments.push({
      key: `e${index}`,
      title: describe(event.step),
      at: event.at,
      state: states[index + 1],
      origin: event.origin,
      gapAfter: gaps[index],
    });
  }
  if (events.length > 0) {
    moments.push({ key: "start", title: "Before all of this", at: null, state: states[0], gapAfter: false });
  }
  return moments;
}

// The document's fields at a moment; those it has now but didn't have then are listed too, as not there, and
// those whose value isn't known as such.
function FieldRows({
  document,
  now,
  changed,
  unknown,
}: {
  document: Doc;
  now: Doc | null;
  changed: string[];
  unknown: string[];
}) {
  const tops = (paths: string[]) => new Set(paths.map((path) => path.split(".")[0]));
  const unknownTops = tops(unknown);
  const missing = Object.keys(now ?? {}).filter((key) => !(key in document));

  return (
    <div className="font-mono text-xs leading-relaxed">
      {missing.map((key) => (
        <div
          key={`missing-${key}`}
          className={cn("flex gap-2 rounded px-2 py-px text-subtle", !unknownTops.has(key) && "bg-accent/15")}
        >
          <span className="shrink-0">{key}:</span>
          <span className="font-sans italic">
            {unknownTops.has(key) ? "not known: changed elsewhere, from a value nothing recorded" : "not there"}
          </span>
        </div>
      ))}
      {Object.entries(document).map(([key, value]) => {
        const different = changed.some((path) => path === key || path.startsWith(`${key}.`));
        const classified = classify(value);
        return (
          <div
            key={key}
            className={cn("flex gap-2 rounded px-2 py-px", different && "bg-accent/15")}
            title={different ? "Different from now" : undefined}
          >
            <span className="shrink-0 text-muted">{key}:</span>
            <span
              className={cn(
                "min-w-0 break-all whitespace-pre-wrap",
                classified.kind === "scalar" && TONE_CLASS[classified.tone],
              )}
            >
              {classified.kind === "scalar" ? classified.text : JSON.stringify(value)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

// A document's past: what happened to it and when, the document as it was at each moment, and putting a moment
// back. Restoring is a change like any other, so it can be undone.
export function TimeMachineDialog(props: TimeMachineDialogProps) {
  const { connectionId, database, collection, documentId, locked, confirmWrites, onRestored, onClose } = props;
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const [restoring, setRestoring] = useState(false);
  const [confirm, confirmDialog] = useConfirm();

  const load = useCallback(async () => {
    setError(null);
    try {
      const [history, page] = await Promise.all([
        mongoApiService.documentHistory(connectionId, database, collection, documentId),
        mongoApiService.findDocuments(connectionId, database, collection, {
          filter: JSON.stringify({ _id: documentId }),
          sort: "",
          skip: 0,
          limit: 1,
        }),
      ]);
      setTimeline(rebuild(eventsOf(history), (page.documents[0] as Doc | undefined) ?? null));
    } catch (cause) {
      setError(errorMessage(cause, "Failed to read the document's history"));
    }
  }, [connectionId, database, collection, documentId]);

  useEffect(() => void load(), [load]);

  const moments = useMemo(() => (timeline ? momentsOf(timeline) : []), [timeline]);
  const moment = moments[Math.min(selected, moments.length - 1)];
  const now = moments[0]?.state?.document ?? null;
  const shown = moment?.state;
  // Fields not known then aren't counted as different.
  const changed = shown
    ? changedPaths(shown.document, now).filter(
        (path) => !(shown.unknown ?? []).some((unknown) => path === unknown || path.startsWith(`${unknown}.`)),
      )
    : [];
  const canRestore = !locked && selected > 0 && shown !== undefined && changed.length > 0;

  const restore = async () => {
    if (!shown || !moment) return;
    const when = moment.at
      ? `on ${new Date(moment.at).toLocaleString(LOCALE)}, after "${moment.title}"`
      : "before everything recorded";
    const approximate = shown.exact
      ? ""
      : " This version is approximate: fields changed out of Taliaturi's sight may not be as they were.";
    const asked =
      confirmWrites || !shown.exact
        ? await confirm({
            title: "Restore this version?",
            description: `The document goes back to how it was ${when}.${approximate} Fields whose value then isn't known keep the one they have now. It can be undone.`,
            confirmLabel: "Restore",
          })
        : true;
    if (!asked) return;

    setRestoring(true);
    setError(null);
    try {
      const target = restorable(shown, now);
      const changeId = crypto.randomUUID();
      if (now && target) {
        await mongoApiService.replaceDocument(connectionId, database, collection, now, target, changeId);
      } else if (!now && target) {
        await mongoApiService.insertDocument(connectionId, database, collection, target, changeId);
      } else if (now && !target) {
        await mongoApiService.deleteDocument(connectionId, database, collection, documentId, changeId);
      }
      onRestored(changeId);
      setSelected(0);
      await load();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to restore this version"));
    } finally {
      setRestoring(false);
    }
  };

  const gaps = moments.some((entry) => entry.gapAfter);

  return (
    <Dialog
      open
      wide="full"
      onClose={onClose}
      title="History of this document"
      description="What happened to it and when, as Taliaturi saw it. Pick a moment to see the document as it was then."
    >
      <div className="grid h-[65vh] grid-cols-[minmax(0,2fr)_minmax(0,3fr)] text-xs" data-fill>
        <div className="flex min-h-0 flex-col border-r">
          {moments.length > 1 && (
            <div className="border-b px-4 py-2">
              <input
                type="range"
                min={0}
                max={moments.length - 1}
                value={moments.length - 1 - selected}
                onChange={(event) => setSelected(moments.length - 1 - Number(event.target.value))}
                aria-label="Moment in the document's history"
                className="w-full accent-[var(--accent)]"
              />
              <div className="flex justify-between text-subtle">
                <span>Oldest</span>
                <span>Now</span>
              </div>
            </div>
          )}
          <ol className="min-h-0 flex-1 overflow-auto py-1" aria-label="What happened to the document">
            {timeline === null && !error && (
              <li className="flex items-center gap-1.5 px-4 py-3 text-muted">
                <LoaderCircle className="size-3.5 animate-spin" />
                Reading its history…
              </li>
            )}
            {moments.map((entry, index) => (
              <li key={entry.key}>
                {entry.gapAfter && (
                  <p className="mx-4 my-1 flex items-center gap-1.5 border-y border-dashed py-1 text-subtle">
                    <CircleDashed className="size-3.5 shrink-0" />
                    Changed out of sight here
                  </p>
                )}
                <button
                  type="button"
                  onClick={() => setSelected(index)}
                  aria-current={index === selected}
                  className={cn(
                    "flex w-full items-start gap-2 px-4 py-1.5 text-left hover:bg-hover",
                    index === selected && "bg-selected",
                  )}
                >
                  <span className="mt-0.5 shrink-0 text-subtle [&>svg]:size-3.5">
                    {entry.origin ? ORIGIN[entry.origin].icon : <History />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-fg">{entry.title}</span>
                    <span className="block truncate text-subtle">
                      {entry.origin ? ORIGIN[entry.origin].label : index === 0 ? "As it is on the server" : ""}
                      {entry.at !== null && (
                        <span title={new Date(entry.at).toLocaleString(LOCALE)}> · {timeAgo(entry.at)}</span>
                      )}
                    </span>
                  </span>
                </button>
              </li>
            ))}
            {timeline && moments.length === 1 && (
              <li className="px-4 py-3 text-muted">
                Nothing is known to have happened to it yet. Changes made here are kept from now on, and so are those of
                other applications while its collection's Live changes are watched.
              </li>
            )}
          </ol>
          {gaps && (
            <p className="border-t px-4 py-2 text-subtle">
              Where it changed out of sight, earlier versions may differ in fields Taliaturi didn't see change.
              Watching Live changes keeps track of other applications too.
            </p>
          )}
        </div>

        <div className="flex min-h-0 flex-col">
          <div className="flex items-center gap-2 border-b px-4 py-2">
            <span className="min-w-0 flex-1 truncate">
              {moment?.at ? new Date(moment.at).toLocaleString(LOCALE) : (moment?.title ?? "")}
              {shown && !shown.exact && <span className="ml-2 text-subtle">· approximate</span>}
            </span>
            {selected > 0 && shown && (
              <span className="text-subtle">
                {changed.length === 0 ? "Same as now" : `${changed.length} different from now`}
              </span>
            )}
            {!locked && selected > 0 && (
              <Button
                variant="primary"
                className="h-7 text-xs"
                disabled={!canRestore || restoring}
                onClick={() => void restore()}
              >
                {restoring ? <LoaderCircle className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
                Restore this version
              </Button>
            )}
          </div>
          {error && <p className="border-b px-4 py-2 break-words text-danger">{error}</p>}
          <div className="min-h-0 flex-1 overflow-auto p-2">
            {shown === undefined ? (
              timeline && <p className="p-2 text-muted">Not known: nothing recorded tells how it was at this moment.</p>
            ) : shown.document === null ? (
              <p className="p-2 text-muted">
                {selected === 0 ? "The document doesn't exist now." : "The document didn't exist at this moment."}
              </p>
            ) : (
              <FieldRows
                document={shown.document}
                now={selected === 0 ? null : now}
                changed={selected === 0 ? [] : changed}
                unknown={shown.unknown ?? []}
              />
            )}
          </div>
        </div>
      </div>
      {confirmDialog}
    </Dialog>
  );
}
