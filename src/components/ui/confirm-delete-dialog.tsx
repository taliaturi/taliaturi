import { useState, type FormEvent, type ReactNode } from "react";
import { errorMessage } from "../../lib/format";
import { Button } from "./button";
import { Dialog } from "./dialog";
import { Input, Label } from "./field";

interface ConfirmDeleteDialogProps {
  // The name of what is deleted, which has to be typed to confirm.
  name: string;
  title: string;
  description: string;
  // What the user should know before confirming.
  warning: ReactNode;
  confirmLabel: string;
  onClose: () => void;
  // Does the deletion. Rejects with the reason when it fails; the dialog then stays open.
  onDelete: () => Promise<void>;
}

// For deletions that can't be undone: typing the name is the confirmation, so that nothing this
// destructive is one click away.
export function ConfirmDeleteDialog({
  name,
  title,
  description,
  warning,
  confirmLabel,
  onClose,
  onDelete,
}: ConfirmDeleteDialogProps) {
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirmed = typed === name;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!confirmed || deleting) return;

    setDeleting(true);
    setError(null);

    try {
      await onDelete();
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, "The deletion failed"));
      setDeleting(false);
    }
  };

  return (
    <Dialog open onClose={() => !deleting && onClose()} title={title} description={description}>
      <form onSubmit={(event) => void handleSubmit(event)}>
        <div className="space-y-3 px-5 py-4">
          <p className="rounded-md border border-danger/40 px-3 py-2 text-xs text-danger">{warning}</p>
          <div>
            <Label htmlFor="confirm-delete-name">
              Type <span className="font-mono text-fg">{name}</span> to confirm
            </Label>
            <Input
              id="confirm-delete-name"
              autoFocus
              autoComplete="off"
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
                setError(null);
              }}
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>
          <p className="min-h-5 text-xs break-words text-danger" role="status">
            {error}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
          <Button variant="ghost" disabled={deleting} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={!confirmed || deleting}>
            {deleting ? "Deleting…" : confirmLabel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
