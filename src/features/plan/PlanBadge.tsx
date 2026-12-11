import { Gauge, TriangleAlert, Zap } from "lucide-react";
import { cn } from "../../lib/cn";
import type { QueryPlan } from "../../services/mongoApiService";
import { planBadge } from "./queryPlan";

// Whether the filter on screen uses an index, in a few words; a click explains it.
// It is the part of the results bar that gives way, down to its icon, so the paging buttons stay in view.
export function PlanBadge({ plan, onClick }: { plan: QueryPlan; onClick: () => void }) {
  const { tone, text } = planBadge(plan);
  const Icon = tone === "warning" ? TriangleAlert : tone === "good" ? Zap : Gauge;

  return (
    <button
      type="button"
      title={`${text}: how this filter runs, and the index that would serve it`}
      onClick={onClick}
      className={cn(
        "ml-2 flex h-5 max-w-64 min-w-6 items-center gap-1 rounded px-1.5 hover:bg-hover",
        tone === "warning" ? "text-warning" : "text-muted hover:text-fg",
      )}
    >
      <Icon className="size-3 shrink-0" />
      <span className="truncate">{text}</span>
    </button>
  );
}
