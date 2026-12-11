import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { createContext, useContext, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { useDialogHost } from "../../features/activity/jobs";
import { IconButton } from "./button";

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  // For content that needs room, such as a table; "full" for two documents side by side.
  wide?: boolean | "full";
  children: ReactNode;
}

// Inside a tab, a tool's dialog is shown in the tab's place instead of over the window. Only the tool's own
// dialog is: the ones it opens in turn, such as a confirmation, are shown over the window as usual.
const InTab = createContext(false);

export function InTabProvider({ children }: { children: ReactNode }) {
  return <InTab.Provider value>{children}</InTab.Provider>;
}

export function Dialog({ open, onClose, title, description, wide, children }: DialogProps) {
  const host = useDialogHost();
  const inTab = useContext(InTab);

  if (inTab) {
    if (!open) return null;
    return (
      <section className="flex min-h-0 flex-1 flex-col">
        <header className="shrink-0 border-b px-5 py-3">
          <h2 className="text-sm font-semibold">{title}</h2>
          {description && <p className="mt-0.5 text-xs text-muted">{description}</p>}
        </header>
        {/* What a tool marks data-fill (its list, chart or drawing) takes the height the tab has. A button
            marked data-close goes, with its bar when it was alone there: the tab closes from its own ×. */}
        <div className="flex min-h-0 flex-1 flex-col overflow-auto [&_:has(>[data-close]:only-child)]:hidden [&_[data-close]]:hidden [&>[data-fill]]:h-auto [&>[data-fill]]:max-h-none [&>[data-fill]]:min-h-0 [&>[data-fill]]:flex-1">
          <InTab.Provider value={false}>{children}</InTab.Provider>
        </div>
      </section>
    );
  }

  return (
    // While its job runs, closing the window only hides it: the job goes on, followed from the status bar.
    <DialogPrimitive.Root
      open={open && (host?.visible ?? true)}
      onOpenChange={(next) => {
        if (next) return;
        if (host?.busy) host.hide();
        else onClose();
      }}
    >
      <DialogPrimitive.Portal>
        {/* Shade and dialog share one layer, so a dialog opened from another lies wholly above it, shade
            included, rather than its shade falling under the first dialog. */}
        <div className="fixed inset-0 z-40">
          <DialogPrimitive.Overlay className="fixed inset-0 bg-overlay" />
          <DialogPrimitive.Content
            // A control marked data-autofocus takes the focus rather than the first one, the × of the title bar.
            onOpenAutoFocus={(event) => {
              const marked = (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>("[data-autofocus]");
              if (!marked) return;
              event.preventDefault();
              marked.focus();
            }}
            className={cn(
              "fixed top-1/2 left-1/2 max-w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 rounded-lg border bg-elevated shadow-2xl focus:outline-none",
              wide === "full" ? "w-[1100px]" : wide ? "w-[760px]" : "w-[520px]",
            )}
          >
            <div className="flex items-start justify-between gap-4 border-b px-5 py-4">
              <div>
                <DialogPrimitive.Title className="text-sm font-semibold">{title}</DialogPrimitive.Title>
                <DialogPrimitive.Description className="mt-0.5 text-xs text-muted">
                  {description}
                </DialogPrimitive.Description>
                {host?.busy && (
                  <p className="mt-1 text-xs text-accent">
                    Closing this window doesn't stop it: it goes on, followed from the status bar.
                  </p>
                )}
              </div>
              <DialogPrimitive.Close asChild>
                <IconButton label="Close">
                  <X />
                </IconButton>
              </DialogPrimitive.Close>
            </div>
            {children}
          </DialogPrimitive.Content>
        </div>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
