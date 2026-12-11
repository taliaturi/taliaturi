import { useState, type ReactNode } from "react";
import { Button } from "./button";
import { Dialog } from "./dialog";

interface ConfirmRequest {
  title: string;
  description: string;
  confirmLabel: string;
  resolve: (confirmed: boolean) => void;
}

// Asks a yes/no question in a dialog: `confirm` resolves to the answer, `dialog` must be rendered.
export function useConfirm(): [(question: Omit<ConfirmRequest, "resolve">) => Promise<boolean>, ReactNode] {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);

  const confirm = (question: Omit<ConfirmRequest, "resolve">) =>
    new Promise<boolean>((resolve) => setRequest({ ...question, resolve }));

  const answer = (confirmed: boolean) => {
    request?.resolve(confirmed);
    setRequest(null);
  };

  const dialog = request && (
    <Dialog open onClose={() => answer(false)} title={request.title} description={request.description}>
      <div className="flex justify-end gap-2 px-5 py-3">
        {/* The safe answer has the focus, so that an Enter pressed in a hurry changes nothing. */}
        <Button variant="ghost" autoFocus data-autofocus onClick={() => answer(false)}>
          Cancel
        </Button>
        <Button variant="danger" onClick={() => answer(true)}>
          {request.confirmLabel}
        </Button>
      </div>
    </Dialog>
  );

  return [confirm, dialog];
}
