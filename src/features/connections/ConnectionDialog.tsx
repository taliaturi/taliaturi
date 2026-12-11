import { CircleAlert, CircleCheck, Eye, EyeOff, LoaderCircle } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label, Textarea } from "../../components/ui/field";
import { errorMessage } from "../../lib/format";
import { HIDDEN_SECRET, mongoApiService, type Environment, type SshSettings } from "../../services/mongoApiService";
import { EMPTY_SSH, maskedCaret, maskPassword, readServerFields, serverFieldsProblem, sshProblem, unmaskEdit } from "./connectionOptions";
import { SshSection, TlsSection } from "./ConnectionSections";
import { ServerFieldsForm } from "./ServerFieldsForm";
import { cn } from "../../lib/cn";
import { ENVIRONMENTS } from "./environment";

type Feedback =
  | { kind: "none" }
  | { kind: "testing" }
  | { kind: "success"; message: string }
  | { kind: "error"; message: string };

interface ConnectionDialogProps {
  // null creates a new connection, an id edits the saved one.
  connectionId: string | null;
  onClose: () => void;
  // `created` is true for a connection that didn't exist before.
  onSaved: (id: string, created: boolean) => Promise<void> | void;
  onDeleted: (id: string) => Promise<void> | void;
}

export function ConnectionDialog({ connectionId, onClose, onSaved, onDeleted }: ConnectionDialogProps) {
  const [name, setName] = useState("");
  // A new connection starts at a server on this computer, on MongoDB's usual port: the fields show it filled in.
  const [connectionString, setConnectionString] = useState(connectionId === null ? "mongodb://localhost:27017" : "");
  const [environment, setEnvironment] = useState<Environment>("none");
  // Placeholder shown instead of the saved password, while the connection has one.
  const [hiddenPassword, setHiddenPassword] = useState<string | null>(null);
  const [loading, setLoading] = useState(connectionId !== null);
  const [busy, setBusy] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const [feedback, setFeedback] = useState<Feedback>({ kind: "none" });
  const [ssh, setSsh] = useState<SshSettings | null>(null);
  // The SSH password or key passphrase; HIDDEN_SECRET while the saved one is kept.
  const [sshSecret, setSshSecret] = useState("");
  // Separate fields, or the connection string as text; a string the fields can't show opens as text.
  const [mode, setMode] = useState<"fields" | "string">("fields");
  // Whether the password is shown in clear in the connection string as text; masked until asked, so that
  // neither a glance nor a copy of the text gives it away.
  const [stringPasswordShown, setStringPasswordShown] = useState(false);
  // Where the caret goes once a masked edit is shown: the text shown changes under it, so the browser's
  // own place for it would be wrong.
  const stringField = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caret.current === null || !stringField.current) return;
    stringField.current.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  // An edit to the text shown masked: the password kept, changed or added to, the caret where it belongs.
  const editMaskedString = (shown: string, typedAt: number) => {
    const next = unmaskEdit(connectionString, shown);
    caret.current = maskedCaret(shown, maskPassword(next), typedAt);
    setConnectionString(next);
  };

  useEffect(() => {
    if (connectionId === null) {
      return;
    }

    let cancelled = false;

    mongoApiService
      .getConnection(connectionId)
      .then((connection) => {
        if (cancelled) return;

        if (connection) {
          setName(connection.name);
          setConnectionString(connection.connectionString);
          if (!readServerFields(connection.connectionString)) setMode("string");
          setHiddenPassword(connection.hiddenPassword);
          setEnvironment(connection.environment);
          setSsh(connection.ssh);
          setSshSecret(connection.sshSecretSaved ? HIDDEN_SECRET : "");
        } else {
          setFeedback({ kind: "error", message: "This connection no longer exists." });
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setFeedback({ kind: "error", message: errorMessage(error, "Failed to load connection") });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId]);

  const trimmedName = name.trim();
  const trimmedString = connectionString.trim();
  const disabled = loading || busy || feedback.kind === "testing";
  const fields = readServerFields(connectionString);
  const fieldsProblem = mode === "fields" && fields ? serverFieldsProblem(fields) : null;
  const tunnelProblem = ssh ? sshProblem(ssh, trimmedString) : null;
  const sshInput = ssh ? { ...ssh, secret: sshSecret === "" ? null : sshSecret } : null;

  // True while the saved password is still masked in the text.
  const passwordHidden = hiddenPassword !== null && connectionString.includes(hiddenPassword);

  // A saved password stands in the text as the same dots as the mask: it is masked too.
  const stringMasked = passwordHidden || maskPassword(connectionString) !== connectionString;

  // A saved password is read from the credential store the first time it is shown.
  const toggleStringPassword = async () => {
    if (!stringPasswordShown && passwordHidden) await handleReveal();
    setStringPasswordShown(!stringPasswordShown);
  };

  const handleReveal = async () => {
    if (connectionId === null) return;

    try {
      setConnectionString(await mongoApiService.revealConnectionString(connectionId, connectionString));
    } catch (error) {
      setFeedback({ kind: "error", message: errorMessage(error, "Failed to show the password") });
    }
  };

  const handleTest = async () => {
    setFeedback({ kind: "testing" });

    try {
      const result = await mongoApiService.testConnection(trimmedString, connectionId, sshInput);
      // The key seen now is the one to expect from then on, once the connection is saved.
      if (ssh && result.sshHostKey && !ssh.hostKey) setSsh({ ...ssh, hostKey: result.sshHostKey });
      setFeedback({
        kind: "success",
        message: result.sshHostKey ? `Connection successful, through the SSH server (key ${result.sshHostKey}).` : "Connection successful.",
      });
    } catch (error) {
      setFeedback({ kind: "error", message: errorMessage(error, "Connection failed") });
    }
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);

    try {
      const id = connectionId ?? crypto.randomUUID();
      await mongoApiService.upsertConnection({
        id,
        name: trimmedName,
        connectionString: trimmedString,
        environment,
        ssh: sshInput,
      });
      await onSaved(id, connectionId === null);
      onClose();
    } catch (error) {
      setFeedback({ kind: "error", message: errorMessage(error, "Failed to save connection") });
      setBusy(false);
    }
  };

  // Deleting can't be undone: it asks first.
  const handleDelete = async () => {
    if (connectionId === null) return;
    const deleted = await confirm({
      title: `Delete the connection ${trimmedName || "without a name"}?`,
      description:
        "Its address, password and saved filters are removed from this computer. The databases on the server are not touched.",
      confirmLabel: "Delete connection",
    });
    if (!deleted) return;

    setBusy(true);

    try {
      await mongoApiService.deleteConnection(connectionId);
      await onDeleted(connectionId);
      onClose();
    } catch (error) {
      setFeedback({ kind: "error", message: errorMessage(error, "Failed to delete connection") });
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={connectionId === null ? "New connection" : "Edit connection"}
      description="The address and the password are kept in your system's credential store, not in the app's files."
    >
      <form onSubmit={(event) => void handleSave(event)}>
        <div className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-4">
          <div>
            <Label htmlFor="connection-name">Name</Label>
            <Input
              id="connection-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Local development"
              disabled={loading}
              autoFocus
            />
          </div>
          <div className="flex items-center gap-1 text-xs" role="group" aria-label="How to enter the server">
            {(
              [
                ["fields", "Host and user"],
                ["string", "Connection string"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={mode === id}
                disabled={loading || (id === "fields" && !fields)}
                title={
                  id === "fields" && !fields
                    ? "This connection string lists several servers or uses another format: edit it as text"
                    : undefined
                }
                onClick={() => setMode(id)}
                className={cn(
                  "h-6 rounded px-2 disabled:opacity-50",
                  mode === id ? "bg-selected text-fg" : "text-muted hover:bg-hover hover:text-fg",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          {mode === "fields" && fields ? (
            <ServerFieldsForm
              fields={fields}
              connectionString={connectionString}
              hiddenPassword={hiddenPassword}
              disabled={loading}
              onChange={setConnectionString}
              onReveal={handleReveal}
            />
          ) : (
            <div>
              <div className="flex items-center justify-between">
                <Label htmlFor="connection-string">Connection string</Label>
                {(stringPasswordShown || stringMasked) && (
                  <IconButton
                    label={stringPasswordShown ? "Hide the password" : "Show the password"}
                    disabled={disabled}
                    onClick={() => void toggleStringPassword()}
                  >
                    {stringPasswordShown ? <EyeOff /> : <Eye />}
                  </IconButton>
                )}
              </div>
              <Textarea
                id="connection-string"
                value={stringPasswordShown ? connectionString : maskPassword(connectionString)}
                ref={stringField}
                onChange={(event) =>
                  stringPasswordShown
                    ? setConnectionString(event.target.value)
                    : editMaskedString(event.target.value, event.target.selectionEnd)
                }
                placeholder="mongodb://localhost:27017"
                rows={3}
                spellCheck={false}
                disabled={loading}
                className="font-mono text-xs"
              />
              {stringMasked && !stringPasswordShown && (
                <p className="mt-1.5 text-xs text-subtle">
                  The password is hidden. Leave it as it is to keep it, or type over it to change it.
                </p>
              )}
            </div>
          )}

          <TlsSection connectionString={connectionString} onChange={setConnectionString} />
          <SshSection
            ssh={ssh}
            secret={sshSecret}
            secretHidden={sshSecret === HIDDEN_SECRET}
            connectionString={trimmedString}
            initial={EMPTY_SSH}
            onChange={setSsh}
            onSecretChange={setSshSecret}
          />

          <div>
            <Label htmlFor="connection-environment">Environment</Label>
            <select
              id="connection-environment"
              value={environment}
              onChange={(event) => setEnvironment(event.target.value as Environment)}
              disabled={loading}
              className="h-8 w-full rounded-md border bg-app px-2 text-[13px] text-fg focus-visible:border-accent focus-visible:outline-none"
            >
              {ENVIRONMENTS.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}
                </option>
              ))}
            </select>
            <p className="mt-1.5 text-xs text-subtle">
              {environment === "production"
                ? "Opens read-only. Writes have to be unlocked, and every change to a document asks for confirmation."
                : "Shown next to the connection's name, so that environments are easy to tell apart."}
            </p>
          </div>

          <div className="flex min-h-5 items-start gap-1.5 text-xs" role="status">
            {feedback.kind === "testing" && (
              <>
                <LoaderCircle className="mt-px size-3.5 shrink-0 animate-spin text-muted" />
                <span className="text-muted">Testing connection…</span>
              </>
            )}
            {feedback.kind === "success" && (
              <>
                <CircleCheck className="mt-px size-3.5 shrink-0 text-accent" />
                <span className="text-accent">{feedback.message}</span>
              </>
            )}
            {feedback.kind === "none" && tunnelProblem && <span className="text-muted">{tunnelProblem}</span>}
            {feedback.kind === "error" && (
              <>
                <CircleAlert className="mt-px size-3.5 shrink-0 text-danger" />
                <span className="break-words text-danger">{feedback.message}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 border-t px-5 py-3">
          {connectionId !== null && (
            <Button variant="ghost" disabled={disabled} onClick={() => void handleDelete()}>
              Delete
            </Button>
          )}
          {/* Why Save can't be pressed yet, when it is only for something left empty. */}
          <span className="flex-1 text-xs text-muted">
            {!loading && !trimmedString ? "Enter the server's address." : !loading && !trimmedName ? "Name the connection to save it." : null}
          </span>
          <Button
            disabled={disabled || !trimmedString || fieldsProblem !== null || tunnelProblem !== null}
            onClick={() => void handleTest()}
          >
            Test
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={disabled || !trimmedName || !trimmedString || fieldsProblem !== null || tunnelProblem !== null}
          >
            Save
          </Button>
        </div>
      </form>
      {confirmDialog}
    </Dialog>
  );
}
