import { GitCompareArrows, X } from "lucide-react";
import { ChipValue } from "../documents/FilterBar";
import { connectionName, useWorkspace } from "../../app/workspace";
import { useCompare } from "./compareContext";

interface MarkedBarProps {
  connectionId: string;
  database: string;
  collection: string;
}

// Reminds, in every collection, which document is marked for comparison and where it is.
export function MarkedBar({ connectionId, database, collection }: MarkedBarProps) {
  const compare = useCompare();
  const workspace = useWorkspace();
  const marked = compare?.marked;
  if (!compare || !marked) return null;

  const here = marked.connectionId === connectionId && marked.database === database && marked.collection === collection;

  return (
    <div className="flex shrink-0 items-center gap-2 border-b bg-selected px-3 py-1 text-xs">
      <GitCompareArrows className="size-3.5 shrink-0 text-accent" />
      <span className="shrink-0">Marked for comparison:</span>
      <span className="min-w-0 truncate font-mono text-muted">
        {here ? (
          <span className="font-sans">this collection, </span>
        ) : (
          <span className="font-sans">
            {connectionName(workspace, marked.connectionId)} · {marked.database}.{marked.collection},{" "}
          </span>
        )}
        <span className="font-sans">_id </span>
        <ChipValue value={marked.id} />
      </span>
      <span className="flex-1" />
      <span className="hidden shrink-0 text-subtle sm:inline">Compare another from its ⋯ menu</span>
      <button
        type="button"
        onClick={() => compare.mark(null)}
        className="flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-muted hover:bg-hover hover:text-fg"
      >
        <X className="size-3" />
        Unmark
      </button>
    </div>
  );
}
