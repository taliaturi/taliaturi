import { CircleCheck, Lightbulb, LoaderCircle, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { errorMessage } from "../../lib/format";
import { mongoApiService, type IndexKey, type QueryPlan } from "../../services/mongoApiService";
import { alreadyServed, describePlan, keysText, needsBetterIndex, proposeIndex } from "./queryPlan";

type Loaded = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; plan: QueryPlan };

interface QueryPlanDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  // The query on screen, in Extended JSON.
  filter: string;
  sort: string;
  // Documents per page, as the page was read.
  limit: number;
  // Why indexes can't be created here, when they can't.
  cannotCreate: string | null;
  onCreateIndex: (keys: IndexKey[]) => void;
  onClose: () => void;
}

// How the server runs the filter on screen, in words, with the index that would serve it better.
export function QueryPlanDialog({
  connectionId,
  database,
  collection,
  filter,
  sort,
  limit,
  cannotCreate,
  onCreateIndex,
  onClose,
}: QueryPlanDialogProps) {
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .explainFilter(connectionId, database, collection, filter, sort, limit, true)
      .then((plan) => !cancelled && setLoaded({ status: "ready", plan }))
      .catch(
        (cause) =>
          !cancelled && setLoaded({ status: "error", message: errorMessage(cause, "Failed to explain the query") }),
      );

    return () => {
      cancelled = true;
    };
  }, [connectionId, database, collection, filter, sort, limit]);

  const proposal = proposeIndex(filter, sort);

  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title="How this filter runs"
      description="What MongoDB does to answer the filter and sort on screen, measured on the current page."
    >
      <div className="space-y-4 px-5 py-4 text-xs">
        <p className="space-x-3 font-mono text-xs text-subtle">
          <span>filter {filter || "{}"}</span>
          {sort && <span>sort {sort}</span>}
        </p>

        {loaded.status === "loading" && (
          <p className="flex items-center gap-1.5 text-muted" role="status">
            <LoaderCircle className="size-3.5 animate-spin" />
            Asking the server…
          </p>
        )}
        {loaded.status === "error" && <p className="break-words text-danger">{loaded.message}</p>}

        {loaded.status === "ready" && (
          <>
            <div className="space-y-2 leading-relaxed">
              {describePlan(loaded.plan, filter !== "").map((line) => (
                <p key={line}>{line}</p>
              ))}
              {loaded.plan.measured === null && (
                <p className="text-muted">Running the query to measure it took too long, so only the plan is shown.</p>
              )}
            </div>

            {!needsBetterIndex(loaded.plan) ? (
              <p className="flex items-center gap-1.5 text-muted">
                <CircleCheck className="size-4 text-accent" />
                Nothing to improve: no new index would make it faster.
              </p>
            ) : proposal?.kind === "index" && !alreadyServed(proposal.keys, loaded.plan) ? (
              <Advice keys={proposal.keys} cannotCreate={cannotCreate} onCreate={() => onCreateIndex(proposal.keys)} />
            ) : proposal?.kind === "none" ? (
              <p className="flex items-start gap-1.5 text-muted">
                <Lightbulb className="mt-px size-3.5 shrink-0" />
                {proposal.reason}
              </p>
            ) : null}
          </>
        )}

        <div className="flex justify-end pt-1">
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function Advice({
  keys,
  cannotCreate,
  onCreate,
}: {
  keys: IndexKey[];
  cannotCreate: string | null;
  onCreate: () => void;
}) {
  return (
    <div className="space-y-2 rounded-md border border-accent/40 bg-accent/10 px-3 py-2.5">
      <p className="flex items-start gap-1.5">
        <Lightbulb className="mt-px size-3.5 shrink-0 text-accent" />
        <span>
          An index on <span className="font-mono">{keysText(keys)}</span> would serve this filter
          {keys.length > 1 && ": fields compared for equality first, then the sort, then ranges"}.
        </span>
      </p>
      <p className="text-muted">
        Every index takes space and slows writes a little. Create it for filters that run often or on large collections.
      </p>
      <div className="flex items-center gap-2">
        <Button className="h-7 text-xs" disabled={cannotCreate !== null} onClick={onCreate}>
          <Plus className="size-3.5" />
          Create this index…
        </Button>
        {cannotCreate && <span className="text-muted">{cannotCreate}</span>}
      </div>
    </div>
  );
}
