import { CircleCheck, LoaderCircle } from "lucide-react";
import { useState } from "react";
import { Button } from "../components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover";
import { closeDialog, showDialog, useJobs } from "../features/activity/jobs";

const percent = (share: number) => `${Math.round(share * 100)}%`;

// The status bar's part about jobs: those running, whose windows may be closed, and those that ended out of
// sight. Each opens its window again, with its progress or how it went.
export function JobsButton() {
  const jobs = useJobs();
  const [open, setOpen] = useState(false);
  if (jobs.length === 0) return null;

  const running = jobs.filter((job) => job.job);
  const label =
    running.length === 1 && running[0].job
      ? `${running[0].job.title}${running[0].job.share === null ? "…" : ` ${percent(running[0].job.share)}`}`
      : running.length > 1
        ? `${running.length} jobs running`
        : jobs.length === 1
          ? `${jobs[0].finished}: finished`
          : `${jobs.length} jobs finished`;
  const show = (id: number) => {
    setOpen(false);
    showDialog(id);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="mr-1 flex h-5 max-w-72 min-w-0 items-center gap-1 rounded px-1.5 text-accent hover:bg-hover"
        >
          {running.length > 0 ? (
            <LoaderCircle className="size-3 shrink-0 animate-spin" />
          ) : (
            <CircleCheck className="size-3 shrink-0" />
          )}
          <span className="truncate">{label}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-80 p-1 text-xs">
        <ul className="divide-y">
          {jobs.map((entry) => (
            <li key={entry.id} className="space-y-1.5 px-2 py-2">
              <div className="flex items-start gap-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-fg">{entry.job?.title ?? entry.finished}</span>
                  <span className="block truncate text-muted">
                    {entry.job ? entry.job.detail : "Finished. Open it to see how it went."}
                  </span>
                </span>
                <Button className="h-6 shrink-0 px-2 text-xs" onClick={() => show(entry.id)}>
                  {entry.job ? "Show" : "See result"}
                </Button>
                {!entry.job && (
                  <Button variant="ghost" className="h-6 shrink-0 px-2 text-xs" onClick={() => closeDialog(entry.id)}>
                    Dismiss
                  </Button>
                )}
              </div>
              {entry.job && (
                <div
                  className="h-1 overflow-hidden rounded-full bg-hover"
                  role="progressbar"
                  aria-label={entry.job.title}
                  aria-valuenow={entry.job.share === null ? undefined : Math.round(entry.job.share * 100)}
                >
                  <div
                    className={
                      entry.job.share === null
                        ? "h-full w-1/3 animate-pulse bg-accent"
                        : "h-full bg-accent transition-[width]"
                    }
                    style={entry.job.share === null ? undefined : { width: percent(entry.job.share) }}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
        <p className="px-2 pt-1 pb-1.5 text-subtle">Closing a job's window doesn't stop it.</p>
      </PopoverContent>
    </Popover>
  );
}
