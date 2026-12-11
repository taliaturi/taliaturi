import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import {
  ArchiveRestore,
  CircleAlert,
  CircleCheck,
  FolderOpen,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { connectionName, useWorkspace } from "../../app/workspace";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { errorMessage, formatBytes, LOCALE } from "../../lib/format";
import {
  mongoApiService,
  type BackupFile,
  type BackupPlan,
  type BackupPlanStatus,
} from "../../services/mongoApiService";
import {
  DEFAULT_DRAFT,
  describeMoment,
  describeSchedule,
  fromDraft,
  toDraft,
  WEEKDAYS,
  type ScheduleDraft,
} from "./schedule";
import { useConfirm } from "../../components/ui/confirm";

export const BACKUPS_CHANGED = "backups-changed";
const SHOWN_FILES = 5;
const selectClass =
  "h-8 rounded-md border bg-app px-2 text-[13px] text-fg focus-visible:border-accent focus-visible:outline-none";

interface BackupsDialogProps {
  connectionId: string;
  database: string;
  // Opens the import of an archive, to restore it.
  onRestore: (path: string) => void;
  onClose: () => void;
}

type Loaded =
  { status: "loading" } | { status: "error"; message: string } | { status: "ready"; plans: BackupPlanStatus[] };

// The plans that back up a database on a schedule, their archives, and a way to restore one.
export function BackupsDialog({ connectionId, database, onRestore, onClose }: BackupsDialogProps) {
  const workspace = useWorkspace();
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  // The plan being edited, or a new one.
  const [editing, setEditing] = useState<BackupPlan | "new" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    mongoApiService
      .listBackupPlans()
      .then((plans) =>
        setLoaded({
          status: "ready",
          plans: plans.filter((plan) => plan.connectionId === connectionId && plan.database === database),
        }),
      )
      .catch((cause) =>
        setLoaded({ status: "error", message: errorMessage(cause, "Failed to read the backup plans") }),
      );
  }, [connectionId, database]);

  useEffect(() => {
    load();

    // Backups run on their own: their results arrive as events.
    const stop = listen(BACKUPS_CHANGED, () => load()).catch(() => null);
    return () => {
      void stop.then((unlisten) => unlisten?.());
    };
  }, [load]);

  const plans = loaded.status === "ready" ? loaded.plans : [];

  // Resolves to whether the action went through.
  const act = async (action: () => Promise<unknown>, fallback: string) => {
    setError(null);
    let ok = true;
    try {
      await action();
    } catch (cause) {
      setError(errorMessage(cause, fallback));
      ok = false;
    }
    load();
    return ok;
  };

  const save = (plan: BackupPlan) =>
    act(() => mongoApiService.saveBackupPlan(plan), "Failed to save the plan").then((ok) => {
      if (ok) setEditing(null);
    });

  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title={`Scheduled backups of ${database}`}
      description={`On ${connectionName(workspace, connectionId)}. Backups run while Taliaturi is open; one missed while it was closed runs when it next starts.`}
    >
      <div data-fill className="max-h-[70vh] space-y-3 overflow-y-auto px-5 py-4 text-xs">
        {loaded.status === "loading" && (
          <p className="flex items-center gap-1.5 text-muted">
            <LoaderCircle className="size-3.5 animate-spin" />
            Reading the backup plans…
          </p>
        )}
        {loaded.status === "error" && <p className="break-words text-danger">{loaded.message}</p>}

        {plans.map((plan) =>
          editing !== "new" && editing?.id === plan.id ? (
            <PlanForm key={plan.id} plan={plan} onSave={save} onCancel={() => setEditing(null)} />
          ) : (
            <PlanCard
              key={plan.id}
              plan={plan}
              onEdit={() => setEditing(plan)}
              onRun={() => act(() => mongoApiService.runBackupNow(plan.id), "Failed to back up")}
              onToggle={() =>
                act(
                  () => mongoApiService.saveBackupPlan({ ...plan, enabled: !plan.enabled }),
                  "Failed to save the plan",
                )
              }
              onDelete={() => act(() => mongoApiService.deleteBackupPlan(plan.id), "Failed to delete the plan")}
              onRestore={(path) => {
                onClose();
                onRestore(path);
              }}
            />
          ),
        )}

        {loaded.status === "ready" && plans.length === 0 && editing !== "new" && (
          <p className="text-muted">
            No backups are scheduled for {database}. A schedule writes a ZIP archive of every collection to a folder,
            and keeps only the most recent ones.
          </p>
        )}

        {editing === "new" ? (
          <PlanForm
            plan={null}
            connectionId={connectionId}
            database={database}
            onSave={save}
            onCancel={() => setEditing(null)}
          />
        ) : (
          loaded.status === "ready" && (
            <Button className="h-7 text-xs" onClick={() => setEditing("new")}>
              <Plus className="size-3.5" />
              New schedule
            </Button>
          )
        )}

        {error && <p className="break-words text-danger">{error}</p>}
      </div>
      <div className="flex justify-end border-t px-5 py-3">
        <Button variant="primary" data-close onClick={onClose}>
          Close
        </Button>
      </div>
    </Dialog>
  );
}

interface PlanCardProps {
  plan: BackupPlanStatus;
  onEdit: () => void;
  onRun: () => Promise<unknown>;
  onToggle: () => Promise<unknown>;
  onDelete: () => Promise<unknown>;
  onRestore: (path: string) => void;
}

function PlanCard({ plan, onEdit, onRun, onToggle, onDelete, onRestore }: PlanCardProps) {
  const [running, setRunning] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const busy = running || plan.running;
  // Deleting can't be undone: it asks first.
  const handleDelete = async () => {
    const deleted = await confirm({
      title: "Delete this backup plan?",
      description: "No more backups will be made on this schedule. The archives already made stay in the folder.",
      confirmLabel: "Delete plan",
    });
    if (deleted) void onDelete();
  };
  const last = plan.last;

  return (
    <section className="space-y-2 rounded-md border px-3 py-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="font-medium">
            {describeSchedule(plan.schedule)}
            {!plan.enabled && <span className="ml-2 font-normal text-subtle">Turned off</span>}
          </p>
          <p className="truncate font-mono text-muted" title={plan.folder}>
            {plan.folder}
          </p>
          <p className="text-muted">Keeps the last {plan.keep === 1 ? "backup" : `${plan.keep} backups`}.</p>
        </div>
        <Button
          variant="ghost"
          className="h-7 px-2 text-xs"
          disabled={busy}
          onClick={() => {
            setRunning(true);
            void onRun().finally(() => setRunning(false));
          }}
        >
          {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
          {busy ? "Backing up…" : "Back up now"}
        </Button>
        <Button variant="ghost" className="h-7 px-2 text-xs" onClick={onEdit}>
          <Pencil className="size-3.5" />
          Edit
        </Button>
        <Button variant="ghost" className="h-7 px-2 text-xs" onClick={() => void onToggle()}>
          {plan.enabled ? "Turn off" : "Turn on"}
        </Button>
        <Button
          variant="ghost"
          className="h-7 px-2 text-xs"
          title="Delete the plan; its archives stay in the folder"
          aria-label="Delete the plan"
          onClick={() => void handleDelete()}
        >
          <Trash2 className="size-3.5" />
        </Button>
        {confirmDialog}
      </div>

      <div className="space-y-0.5">
        {last &&
          (last.ok ? (
            <p className="flex items-start gap-1.5">
              <CircleCheck className="mt-px size-3.5 shrink-0 text-accent" />
              <span>
                Last backup {describeMoment(last.at)}: {last.collections}{" "}
                {last.collections === 1 ? "collection" : "collections"}, {last.documents.toLocaleString(LOCALE)} documents
                {last.removed.length > 0 &&
                  `; ${last.removed.length} older ${last.removed.length === 1 ? "archive" : "archives"} deleted`}
                .
              </span>
            </p>
          ) : (
            <p className="flex items-start gap-1.5 text-danger">
              <CircleAlert className="mt-px size-3.5 shrink-0" />
              <span className="break-words">
                The backup {describeMoment(last.at)} failed: {last.message}
              </span>
            </p>
          ))}
        {plan.enabled && plan.nextRun !== null && <p className="text-muted">Next {describeMoment(plan.nextRun)}.</p>}
      </div>

      <Archives folder={plan.folder} database={plan.database} version={last?.at ?? 0} onRestore={onRestore} />
    </section>
  );
}

function Archives({
  folder,
  database,
  version,
  onRestore,
}: {
  folder: string;
  database: string;
  // Changes when a new archive may have been written.
  version: number;
  onRestore: (path: string) => void;
}) {
  const [files, setFiles] = useState<BackupFile[] | null>(null);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .listBackupFiles(folder, database)
      .then((found) => !cancelled && setFiles(found))
      .catch(() => !cancelled && setFiles([]));

    return () => {
      cancelled = true;
    };
  }, [folder, database, version]);

  if (!files || files.length === 0) return null;

  const shown = showAll ? files : files.slice(0, SHOWN_FILES);

  return (
    <div className="space-y-1">
      <p className="text-muted">
        {files.length} {files.length === 1 ? "archive" : "archives"} in the folder
      </p>
      <ul className="divide-y rounded border">
        {shown.map((file) => (
          <li key={file.path} className="flex items-center gap-3 px-2 py-1">
            <span className="min-w-0 flex-1 truncate font-mono" title={file.path}>
              {file.name}
            </span>
            <span className="shrink-0 text-muted">{formatBytes(file.size)}</span>
            <span className="w-36 shrink-0 text-muted">{describeMoment(file.modified)}</span>
            <Button variant="ghost" className="h-6 shrink-0 px-2 text-xs" onClick={() => onRestore(file.path)}>
              <ArchiveRestore className="size-3.5" />
              Restore…
            </Button>
          </li>
        ))}
      </ul>
      {files.length > SHOWN_FILES && (
        <button type="button" className="text-muted hover:text-fg" onClick={() => setShowAll(!showAll)}>
          {showAll ? "Show fewer" : `Show all ${files.length}`}
        </button>
      )}
    </div>
  );
}

interface PlanFormProps {
  // The plan to change, or null for a new one on `connectionId` and `database`.
  plan: BackupPlan | null;
  connectionId?: string;
  database?: string;
  onSave: (plan: BackupPlan) => Promise<void>;
  onCancel: () => void;
}

function PlanForm({ plan, connectionId, database, onSave, onCancel }: PlanFormProps) {
  const [draft, setDraft] = useState<ScheduleDraft>(plan ? toDraft(plan.schedule) : DEFAULT_DRAFT);
  const [folder, setFolder] = useState(plan?.folder ?? "");
  const [keep, setKeep] = useState(String(plan?.keep ?? 7));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const update = (changes: Partial<ScheduleDraft>) => setDraft({ ...draft, ...changes });

  const chooseFolder = async () => {
    const chosen = await open({ title: "Folder for the backups", directory: true, multiple: false }).catch(() => null);
    if (typeof chosen === "string") setFolder(chosen);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();

    const read = fromDraft(draft);
    const kept = Number(keep);
    const reason =
      "problem" in read
        ? read.problem
        : !folder.trim()
          ? "Choose the folder the backups go to"
          : !/^\d+$/.test(keep.trim()) || kept < 1 || kept > 1000
            ? "Keep between 1 and 1000 backups"
            : null;

    setProblem(reason);
    if (reason || "problem" in read) return;

    setSaving(true);
    await onSave({
      id: plan?.id ?? crypto.randomUUID(),
      connectionId: plan?.connectionId ?? connectionId ?? "",
      database: plan?.database ?? database ?? "",
      folder: folder.trim(),
      schedule: read.schedule,
      keep: kept,
      enabled: plan?.enabled ?? true,
    });
    setSaving(false);
  };

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      className="space-y-3 rounded-md border border-accent/40 px-3 py-3"
    >
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor="backup-every">Back up</Label>
          <select
            id="backup-every"
            className={selectClass}
            value={draft.every}
            onChange={(event) => update({ every: event.target.value as ScheduleDraft["every"] })}
          >
            <option value="hours">Every few hours</option>
            <option value="day">Every day</option>
            <option value="week">Every week</option>
          </select>
        </div>
        {draft.every === "hours" && (
          <div className="space-y-1">
            <Label htmlFor="backup-hours">Hours</Label>
            <Input
              id="backup-hours"
              inputMode="numeric"
              value={draft.hours}
              onChange={(event) => update({ hours: event.target.value })}
              className="h-8 w-20"
            />
          </div>
        )}
        {draft.every === "week" && (
          <div className="space-y-1">
            <Label htmlFor="backup-day">On</Label>
            <select
              id="backup-day"
              className={selectClass}
              value={draft.day}
              onChange={(event) => update({ day: Number(event.target.value) })}
            >
              {WEEKDAYS.map((name, index) => (
                <option key={name} value={index}>
                  {name}
                </option>
              ))}
            </select>
          </div>
        )}
        {draft.every !== "hours" && (
          <div className="space-y-1">
            <Label htmlFor="backup-at">At</Label>
            <Input
              id="backup-at"
              type="time"
              value={draft.at}
              onChange={(event) => update({ at: event.target.value })}
              className="h-8 w-28"
            />
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="backup-keep">Keep the last</Label>
          <Input
            id="backup-keep"
            inputMode="numeric"
            value={keep}
            onChange={(event) => setKeep(event.target.value)}
            className="h-8 w-20"
          />
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor="backup-folder">Folder</Label>
        <div className="flex gap-2">
          <Input
            id="backup-folder"
            value={folder}
            placeholder="Where the archives are written"
            onChange={(event) => setFolder(event.target.value)}
            className="h-8 min-w-0 flex-1 font-mono text-xs"
          />
          <Button type="button" className="h-8" onClick={() => void chooseFolder()}>
            <FolderOpen className="size-3.5" />
            Choose…
          </Button>
        </div>
        <p className="text-subtle">
          Archives are named like {plan?.database ?? database}_backup_20261017-020000.zip. Only those are counted and
          deleted when there are more than you keep.
        </p>
      </div>

      {problem && <p className="text-danger">{problem}</p>}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={saving}>
          {plan ? "Save" : "Schedule"}
        </Button>
      </div>
    </form>
  );
}
