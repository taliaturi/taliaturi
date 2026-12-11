import { listen } from "@tauri-apps/api/event";
import { CircleAlert, X } from "lucide-react";
import { useEffect, useState } from "react";
import { connectionName, useWorkspace } from "../../app/workspace";
import { Button, IconButton } from "../../components/ui/button";
import { mongoApiService, type BackupPlanStatus } from "../../services/mongoApiService";
import { BACKUPS_CHANGED } from "./BackupsDialog";
import { describeMoment } from "./schedule";

interface BackupFailuresProps {
  onOpen: (connectionId: string, database: string) => void;
}

// Says, across the top of the window, when a scheduled backup failed since the application started,
// as nobody may be looking at the plans when it happens.
export function BackupFailures({ onOpen }: BackupFailuresProps) {
  const workspace = useWorkspace();
  const [failed, setFailed] = useState<BackupPlanStatus[]>([]);
  // Failures before this are not shown again.
  const [since, setSince] = useState(() => Date.now());

  useEffect(() => {
    const load = () =>
      mongoApiService
        .listBackupPlans()
        .then((plans) => setFailed(plans.filter((plan) => plan.last && !plan.last.ok)))
        .catch(() => {
          // The plans dialog shows why they can't be read.
        });

    void load();
    const stop = listen(BACKUPS_CHANGED, () => void load()).catch(() => null);
    return () => {
      void stop.then((unlisten) => unlisten?.());
    };
  }, []);

  const shown = failed.filter((plan) => plan.last && plan.last.at >= since);
  if (shown.length === 0) return null;

  const first = shown[0];

  return (
    <div
      role="alert"
      className="flex shrink-0 items-center gap-2 border-b bg-danger/10 py-1 pr-2 pl-4 text-xs text-danger"
    >
      <CircleAlert className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate" title={first.last?.message ?? undefined}>
        The scheduled backup of {first.database} on {connectionName(workspace, first.connectionId)} failed{" "}
        {first.last && describeMoment(first.last.at)}: {first.last?.message}
        {shown.length > 1 && ` (and ${shown.length - 1} more)`}
      </span>
      <Button
        variant="ghost"
        className="h-6 shrink-0 px-2 text-xs"
        onClick={() => {
          setSince(Date.now());
          onOpen(first.connectionId, first.database);
        }}
      >
        Open backups
      </Button>
      <IconButton label="Dismiss" className="size-6" onClick={() => setSince(Date.now())}>
        <X />
      </IconButton>
    </div>
  );
}
