import { ExternalLink, LoaderCircle, RefreshCw, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { Input } from "../../components/ui/field";
import { cn } from "../../lib/cn";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type ProfiledOperation, type ProfilerSettings } from "../../services/mongoApiService";
import { collectionOf, describeSettings, groupNotes, groupOperations, LEVELS, type OperationGroup } from "./profiler";

interface ProfilerDialogProps {
  connectionId: string;
  database: string;
  production: boolean;
  // Opens a collection's documents with a filter written as JSON.
  onOpenFilter: (collection: string, filter: string, sort: string) => void;
  onClose: () => void;
}

const millis = (value: number) => (value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`);
const when = (at: number) =>
  new Date(at).toLocaleString(LOCALE, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

function Detail({ group, onOpenFilter }: { group: OperationGroup; onOpenFilter: ProfilerDialogProps["onOpenFilter"] }) {
  const latest: ProfiledOperation = group.latest;
  const notes = groupNotes(group);
  const canOpen = latest.filter !== null && latest.pipeline === null && group.kind === "find";

  return (
    <div className="space-y-2 text-xs">
      <p className="font-mono break-all">
        {group.ns} · {group.kind}
      </p>
      {notes.map((note) => (
        <p key={note.text} className={cn("flex items-start gap-1.5", note.warning ? "text-warning" : "text-muted")}>
          {note.warning && <TriangleAlert className="mt-px size-3.5 shrink-0" />}
          {note.text}
        </p>
      ))}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-muted">
        <dt>Runs</dt>
        <dd className="text-fg">
          {group.count.toLocaleString(LOCALE)}, {millis(group.totalMillis / group.count)} on average, at most{" "}
          {millis(group.maxMillis)}
        </dd>
        <dt>Documents</dt>
        <dd className="text-fg">
          {group.docsExamined.toLocaleString(LOCALE)} examined, {group.returned.toLocaleString(LOCALE)} returned
        </dd>
        <dt>Plan</dt>
        <dd className="font-mono text-fg">{group.plans.join(", ") || "–"}</dd>
        <dt>Latest</dt>
        <dd className="text-fg">
          {when(latest.at)}
          {latest.appName && ` · ${latest.appName}`}
          {latest.user && ` · ${latest.user}`}
          {latest.client && ` · ${latest.client}`}
        </dd>
      </dl>
      {latest.command && (
        <pre className="max-h-48 overflow-auto rounded border bg-app p-2 font-mono text-xs leading-snug whitespace-pre-wrap break-all">
          {latest.command}
        </pre>
      )}
      {canOpen && (
        <Button
          className="h-7 text-xs"
          title="See its plan and the index that would serve it, on the collection's documents"
          onClick={() =>
            onOpenFilter(
              collectionOf(group.ns),
              // Extended JSON, as the documents' filter takes it.
              JSON.stringify(latest.filter),
              latest.sort !== null ? JSON.stringify(latest.sort) : "",
            )
          }
        >
          <ExternalLink className="size-3.5" />
          Open this query on the documents
        </Button>
      )}
    </div>
  );
}

// The slow operations a database's profiler recorded, by the shape of their query, and the profiler's settings.
export function ProfilerDialog({ connectionId, database, production, onOpenFilter, onClose }: ProfilerDialogProps) {
  const [confirm, confirmDialog] = useConfirm();
  const [settings, setSettings] = useState<ProfilerSettings | null>(null);
  const [draft, setDraft] = useState<{ level: number; slowms: string }>({ level: 1, slowms: "100" });
  const [operations, setOperations] = useState<ProfiledOperation[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([
      mongoApiService.profilerSettings(connectionId, database),
      mongoApiService.profiledOperations(connectionId, database, 0),
    ])
      .then(([nextSettings, nextOperations]) => {
        setSettings(nextSettings);
        setDraft({ level: nextSettings.level === 0 ? 1 : nextSettings.level, slowms: String(nextSettings.slowms) });
        setOperations(nextOperations);
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to read the profiler")))
      .finally(() => setLoading(false));
  }, [connectionId, database]);

  useEffect(load, [load]);

  const apply = async (level: number) => {
    const slowms = Number(draft.slowms);
    if (!Number.isInteger(slowms) || slowms < 0) {
      setError("The threshold is a whole number of milliseconds");
      return;
    }
    if (
      production &&
      !(await confirm({
        title: level === 0 ? "Turn the profiler off?" : "Turn the profiler on in production?",
        description:
          level === 2
            ? `Recording every operation of ${database} slows a production server. Turn it off when done.`
            : `This changes how the server records the operations of ${database}.`,
        confirmLabel: level === 0 ? "Turn off" : "Turn on",
      }))
    ) {
      return;
    }
    try {
      await mongoApiService.setProfiler(connectionId, database, level, slowms);
      load();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to change the profiler"));
    }
  };

  const groups = operations ? groupOperations(operations) : [];
  const chosen = groups.find((group) => group.key === selected) ?? groups[0] ?? null;

  return (
    <Dialog
      open
      onClose={onClose}
      wide="full"
      title={`Slow queries of ${database}`}
      description="What the database profiler recorded, grouped by the shape of the query: the same fields and operators with any values."
    >
      <div className="flex flex-wrap items-center gap-2 border-b px-5 py-2 text-xs">
        <span className="min-w-0 flex-1 text-muted" role="status">
          {settings ? describeSettings(settings.level, settings.slowms) : loading ? "Reading the profiler…" : ""}
        </span>
        <select
          aria-label="What to record"
          className="h-7 rounded-md border bg-app px-1.5 text-xs"
          value={draft.level}
          onChange={(event) => setDraft({ ...draft, level: Number(event.target.value) })}
        >
          {LEVELS.filter((option) => option.level > 0).map((option) => (
            <option key={option.level} value={option.level}>
              {option.label}
            </option>
          ))}
        </select>
        {draft.level === 1 && (
          <label className="flex items-center gap-1 text-muted">
            slower than
            <Input
              aria-label="Threshold in milliseconds"
              value={draft.slowms}
              onChange={(event) => setDraft({ ...draft, slowms: event.target.value })}
              className="h-7 w-16 text-xs"
            />
            ms
          </label>
        )}
        <Button className="h-7 text-xs" onClick={() => void apply(draft.level)}>
          {settings?.level ? "Apply" : "Turn on"}
        </Button>
        {settings !== null && settings.level > 0 && (
          <Button variant="ghost" className="h-7 text-xs" onClick={() => void apply(0)}>
            Turn off
          </Button>
        )}
        <Button variant="ghost" className="h-7 px-2 text-xs" disabled={loading} onClick={load}>
          {loading ? <LoaderCircle className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          Refresh
        </Button>
      </div>

      {error && <p className="border-b px-5 py-2 text-xs break-words text-danger">{error}</p>}

      <div data-fill className="grid h-[60vh] grid-cols-[minmax(0,3fr)_minmax(0,2fr)] text-xs">
        <div className="min-h-0 overflow-auto border-r">
          {operations && groups.length === 0 && (
            <p className="p-4 text-muted">
              {settings?.level
                ? "Nothing recorded yet. Use the application, then refresh."
                : "Nothing recorded. Turn the profiler on, use the application, then refresh."}
            </p>
          )}
          {groups.length > 0 && (
            <table className="w-full">
              <thead className="sticky top-0 bg-elevated text-left text-muted">
                <tr>
                  <th className="border-b px-3 py-1.5 font-normal">Query</th>
                  <th className="border-b px-2 py-1.5 text-right font-normal">Runs</th>
                  <th className="border-b px-2 py-1.5 text-right font-normal">Average</th>
                  <th className="border-b px-3 py-1.5 text-right font-normal">In all</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {groups.map((group) => {
                  const warned = groupNotes(group).some((note) => note.warning);
                  return (
                    <tr
                      key={group.key}
                      aria-selected={chosen?.key === group.key}
                      onClick={() => setSelected(group.key)}
                      className={cn(
                        "cursor-pointer border-b align-top hover:bg-hover",
                        chosen?.key === group.key && "bg-selected",
                      )}
                    >
                      <td className="px-3 py-1.5">
                        <p className="flex items-center gap-1 text-muted">
                          {warned && <TriangleAlert className="size-3 shrink-0 text-warning" />}
                          {collectionOf(group.ns)} · {group.kind}
                        </p>
                        <p className="truncate font-mono" title={group.shape ?? undefined}>
                          {group.shape ?? "–"}
                        </p>
                      </td>
                      <td className="px-2 py-1.5 text-right">{group.count.toLocaleString(LOCALE)}</td>
                      <td className="px-2 py-1.5 text-right">{millis(group.totalMillis / group.count)}</td>
                      <td className="px-3 py-1.5 text-right">{millis(group.totalMillis)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        <div className="min-h-0 overflow-auto p-4">
          {chosen ? (
            <Detail group={chosen} onOpenFilter={onOpenFilter} />
          ) : (
            <p className="text-muted">Choose a query to see what makes it slow.</p>
          )}
        </div>
      </div>
      {operations && operations.length >= 500 && (
        <p className="border-t px-5 py-1.5 text-xs text-muted">The latest 500 operations recorded are shown.</p>
      )}
      {confirmDialog}
    </Dialog>
  );
}
