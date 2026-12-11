import { CircleCheck, Eye, EyeOff, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { errorMessage, LOCALE } from "../../lib/format";
import {
  mongoApiService,
  type CloneProgress,
  type CloneSummary,
  type RenameSummary,
  type UserInfo,
} from "../../services/mongoApiService";
import { databaseNameProblem, suggestedCopyName } from "./databaseName";
import { useUnsavedWork } from "../../app/unsaved";
import { useJob } from "../activity/jobs";

type Phase =
  | { kind: "choosing" }
  | { kind: "running"; progress: CloneProgress | null; cancelling: boolean }
  | { kind: "done"; target: string; summary: CloneSummary & Partial<RenameSummary> };

// What a rename knows about the users it has to move.
type UsersState =
  | { kind: "loading" }
  | { kind: "ready"; users: UserInfo[] }
  // They could not be listed, so they can't be moved; the reason is shown.
  | { kind: "unreadable"; reason: string };

interface CloneDatabaseDialogProps {
  // Renaming is a copy followed by the removal of the original, so it shares this dialog.
  mode: "clone" | "rename";
  connectionId: string;
  database: string;
  // Names of the databases of the connection, to keep the new one from clashing.
  existing: string[];
  onClose: () => void;
  // Called when the operation has completed, so the databases can be listed again.
  onCloned: () => void;
}

const plural = (count: number, noun: string, many = `${noun}s`) =>
  `${count.toLocaleString(LOCALE)} ${count === 1 ? noun : many}`;

export function CloneDatabaseDialog({
  mode,
  connectionId,
  database,
  existing,
  onClose,
  onCloned,
}: CloneDatabaseDialogProps) {
  const renaming = mode === "rename";
  const [target, setTarget] = useState(() => (renaming ? database : suggestedCopyName(database, existing)));
  const [phase, setPhase] = useState<Phase>({ kind: "choosing" });
  useUnsavedWork(phase.kind === "running" ? "a database clone in progress" : null);
  useJob(
    phase.kind === "running"
      ? {
          title: `${renaming ? "Renaming" : "Cloning"} ${database}`,
          detail: phase.progress
            ? `Collection ${phase.progress.collectionIndex + 1} of ${phase.progress.collectionCount}: ${phase.progress.collection}`
            : "Starting…",
          share: phase.progress ? phase.progress.collectionIndex / phase.progress.collectionCount : null,
        }
      : null,
  );
  const [error, setError] = useState<string | null>(null);
  const operationId = useRef(crypto.randomUUID());
  const [users, setUsers] = useState<UsersState>({ kind: "loading" });
  // The new password typed for each user, by user name.
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [showPasswords, setShowPasswords] = useState(false);

  useEffect(() => {
    if (!renaming) return;

    let cancelled = false;

    mongoApiService
      .listUsers(connectionId, database)
      .then((overview) => {
        if (!cancelled) setUsers({ kind: "ready", users: overview.users });
      })
      .catch((cause) => {
        if (!cancelled) setUsers({ kind: "unreadable", reason: errorMessage(cause, "Failed to list the users") });
      });

    return () => {
      cancelled = true;
    };
  }, [renaming, connectionId, database]);

  // The user this connection runs as stays where it is; the others get a new password each.
  const movable = users.kind === "ready" ? users.users.filter((user) => !user.isCurrent) : [];
  const kept = users.kind === "ready" ? users.users.filter((user) => user.isCurrent) : [];
  const passwordsMissing = movable.some((user) => !passwords[user.name]);

  const problem =
    databaseNameProblem(target, existing) ??
    (renaming && passwordsMissing ? "Enter a new password for each user to move" : null);
  // A rename starts from the current name, which is not yet a mistake to point out.
  const unchanged = renaming && target.trim() === database;
  const running = phase.kind === "running";
  const verifying = running && phase.progress?.phase === "verifying";

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (problem) return;

    const name = target.trim();
    setError(null);
    setPhase({ kind: "running", progress: null, cancelling: false });

    try {
      const onProgress = (progress: CloneProgress) =>
        setPhase((current) => (current.kind === "running" ? { ...current, progress } : current));

      const summary = renaming
        ? await mongoApiService.renameDatabase(
            connectionId,
            database,
            {
              targetName: name,
              moveUsers: users.kind === "ready",
              users: movable.map((user) => ({ name: user.name, password: passwords[user.name] })),
              operationId: operationId.current,
            },
            onProgress,
          )
        : await mongoApiService.cloneDatabase(connectionId, database, name, operationId.current, onProgress);

      setPhase({ kind: "done", target: name, summary });
      if (!summary.cancelled) onCloned();
    } catch (cause) {
      setPhase({ kind: "choosing" });
      setError(errorMessage(cause, renaming ? "The rename failed" : "The clone failed"));
    }
  };

  const handleCancel = () => {
    setPhase((current) => (current.kind === "running" ? { ...current, cancelling: true } : current));
    void mongoApiService.cancelOperation(operationId.current).catch(() => {
      // If the request can't be delivered the clone simply runs to the end.
    });
  };

  return (
    <Dialog
      open
      // Closing would hide a clone that keeps running: it has to be cancelled first.
      onClose={() => !running && onClose()}
      title={`${renaming ? "Rename" : "Clone"} ${database}`}
      description={
        renaming
          ? "Gives the database a new name, on the same connection."
          : "Copies collections, documents, indexes and views into a new database on the same connection."
      }
    >
      {phase.kind === "choosing" && (
        <form onSubmit={(event) => void handleSubmit(event)}>
          <div className="space-y-3 px-5 py-4">
            <div>
              <Label htmlFor="clone-target">{renaming ? "New name" : "Name of the new database"}</Label>
              <Input
                id="clone-target"
                autoFocus
                value={target}
                onChange={(event) => {
                  setTarget(event.target.value);
                  setError(null);
                }}
                onFocus={(event) => event.target.select()}
                spellCheck={false}
                className="font-mono text-xs"
              />
            </div>
            {renaming ? (
              <ul className="list-disc space-y-1 rounded-md border border-danger/40 py-2 pr-3 pl-7 text-xs text-muted">
                <li>
                  MongoDB can't rename a database: it is copied under the new name, through this app, and the original
                  is deleted once the copy is complete and holds the same number of documents.
                </li>
                <li>Nothing should write to {database} meanwhile; if something does, the rename is abandoned.</li>
                <li>
                  The users and custom roles of {database} are recreated under the new name. MongoDB doesn't give
                  passwords back, so each user needs a new one.
                </li>
                <li>
                  Users defined on other databases that were granted roles on {database} keep pointing at the old name.
                </li>
              </ul>
            ) : (
              <p className="text-xs text-subtle">
                The data is read and written through this app, so a large database takes a while. Changes made to{" "}
                {database} while the clone runs may or may not be included.
              </p>
            )}
            {renaming && (
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-xs font-medium text-muted">
                    Users to move{users.kind === "ready" && ` (${movable.length})`}
                  </span>
                  {movable.length > 0 && (
                    <IconButton
                      label={showPasswords ? "Hide passwords" : "Show passwords"}
                      onClick={() => setShowPasswords(!showPasswords)}
                    >
                      {showPasswords ? <EyeOff /> : <Eye />}
                    </IconButton>
                  )}
                </div>
                {users.kind === "loading" && <p className="text-xs text-muted">Reading the users of {database}…</p>}
                {users.kind === "unreadable" && (
                  <p className="text-xs break-words text-danger">
                    The users of {database} could not be read, so they will not be moved: {users.reason}
                  </p>
                )}
                {users.kind === "ready" && movable.length === 0 && (
                  <p className="text-xs text-subtle">{database} has no users to move.</p>
                )}
                {movable.length > 0 && (
                  <div className="max-h-40 space-y-1.5 overflow-y-auto">
                    {movable.map((user) => (
                      <label key={user.name} className="flex items-center gap-2">
                        <span className="w-2/5 shrink-0 truncate font-mono text-xs" title={user.name}>
                          {user.name}
                        </span>
                        <Input
                          aria-label={`New password for ${user.name}`}
                          type={showPasswords ? "text" : "password"}
                          autoComplete="new-password"
                          placeholder="New password"
                          value={passwords[user.name] ?? ""}
                          onChange={(event) => {
                            setPasswords({ ...passwords, [user.name]: event.target.value });
                            setError(null);
                          }}
                        />
                      </label>
                    ))}
                  </div>
                )}
                {kept.length > 0 && (
                  <p className="mt-1.5 text-xs text-subtle">
                    <span className="font-mono">{kept.map((user) => user.name).join(", ")}</span> is the user this
                    connection is using: it stays defined on {database}, so the connection keeps working.
                  </p>
                )}
              </div>
            )}
            <p className="min-h-5 text-xs break-words text-danger" role="status">
              {error ?? (unchanged ? null : problem)}
            </p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={renaming ? "danger" : "primary"}
              disabled={problem !== null || (renaming && users.kind === "loading")}
            >
              {renaming ? "Rename database" : "Clone database"}
            </Button>
          </div>
        </form>
      )}

      {phase.kind === "running" && (
        <>
          <div className="space-y-3 px-5 py-6" role="status">
            <div className="flex items-center gap-2">
              <LoaderCircle className="size-4 shrink-0 animate-spin text-muted" />
              <span className="truncate">
                {verifying
                  ? "Checking the copy against the original…"
                  : phase.cancelling
                    ? "Cancelling and removing the partial copy…"
                    : phase.progress
                      ? `${phase.progress.phase === "indexing" ? "Building indexes of" : "Copying"} ${phase.progress.collection} (${phase.progress.collectionIndex + 1} of ${phase.progress.collectionCount})`
                      : "Starting…"}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-hover">
              <div
                className="h-full rounded-full bg-accent transition-[width]"
                style={{
                  width: verifying
                    ? "100%"
                    : phase.progress
                      ? `${(phase.progress.collectionIndex / phase.progress.collectionCount) * 100}%`
                      : "0%",
                }}
              />
            </div>
            {!verifying && (
              <p className="text-xs text-muted">{plural(phase.progress?.documents ?? 0, "document")} copied</p>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            {/* Past the copy, stopping would leave two databases: the last steps run to the end. */}
            <Button disabled={phase.cancelling || verifying} onClick={handleCancel}>
              {renaming ? "Cancel rename" : "Cancel clone"}
            </Button>
          </div>
        </>
      )}

      {phase.kind === "done" && (
        <>
          <div className="space-y-2 px-5 py-6" role="status">
            {phase.summary.cancelled ? (
              <p>
                {renaming
                  ? `Rename cancelled. ${database} is unchanged and the partial copy was removed.`
                  : "Clone cancelled. The partial copy was removed."}
              </p>
            ) : (
              <>
                <p className="flex items-center gap-2">
                  <CircleCheck className="size-4 shrink-0 text-accent" />
                  {renaming ? `${database} is now` : "Created"} <span className="font-mono text-xs">{phase.target}</span>
                </p>
                <p className="text-xs text-muted">
                  {plural(phase.summary.collections, "collection")}, {plural(phase.summary.documents, "document")},{" "}
                  {plural(phase.summary.indexes, "index", "indexes")}
                  {renaming &&
                    `, ${plural(phase.summary.users?.length ?? 0, "user")}, ${plural(phase.summary.roles?.length ?? 0, "custom role")}`}
                  .
                </p>
                {(phase.summary.keptUsers?.length ?? 0) > 0 && (
                  <p className="text-xs text-muted">
                    Still defined on {database}, because this connection uses it:{" "}
                    <span className="font-mono">{phase.summary.keptUsers?.join(", ")}</span>.
                  </p>
                )}
                {phase.summary.warnings?.map((warning) => (
                  <p key={warning} className="text-xs break-words text-danger">
                    {warning}
                  </p>
                ))}
              </>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
