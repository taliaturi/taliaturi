import { getVersion } from "@tauri-apps/api/app";
import { useEffect, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { formatBytes, LOCALE } from "../../lib/format";
import { checkForUpdates, useUpdateState } from "./updates";

// The version running, once known; null outside the desktop application.
export function useAppVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    getVersion()
      .then(setVersion)
      .catch(() => setVersion(null));
  }, []);
  return version;
}

interface UpdateDialogProps {
  // Installs, after asking when it would lose work.
  onInstall: () => void;
  onClose: () => void;
}

// A newer version: what changed, and installing it, or how the download goes.
export function UpdateDialog({ onInstall, onClose }: UpdateDialogProps) {
  const state = useUpdateState();
  const current = useAppVersion();
  const running = current ? `You have version ${current}.` : "";

  if (state.status === "available") {
    // The server's date starts with the day ("2026-11-02 10:00:00.0 +00:00:00"), which is all that is shown.
    const released = state.date ? new Date(`${state.date.slice(0, 10)}T00:00:00`) : null;
    return (
      <Dialog
        open
        onClose={onClose}
        title={`Taliaturi ${state.version} is available`}
        description={[
          running,
          released && !Number.isNaN(released.getTime()) ? `Released on ${released.toLocaleDateString(LOCALE)}.` : "",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <div className="px-5 py-4">
          <h3 className="mb-1.5 text-xs font-semibold tracking-wide text-muted uppercase">What's new</h3>
          <p className="max-h-64 overflow-y-auto text-sm whitespace-pre-wrap">
            {state.notes || "No notes were published with this version."}
          </p>
          <p className="mt-3 text-xs text-subtle">Installing closes Taliaturi and opens the new version.</p>
        </div>
        <div className="flex justify-end gap-2 border-t px-5 py-3">
          <Button variant="ghost" autoFocus onClick={onClose}>
            Later
          </Button>
          <Button variant="primary" onClick={onInstall}>
            Install and restart
          </Button>
        </div>
      </Dialog>
    );
  }

  if (state.status === "downloading" || state.status === "installing") {
    const share = state.status === "installing" ? 1 : state.total ? state.received / state.total : null;
    return (
      <Dialog
        open
        onClose={onClose}
        title={`Installing Taliaturi ${state.version}`}
        description="Taliaturi restarts by itself when the new version is in place."
      >
        <div className="space-y-2 px-5 py-4">
          <div
            className="h-1.5 overflow-hidden rounded-full bg-hover"
            role="progressbar"
            aria-valuenow={share === null ? undefined : Math.round(share * 100)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className={
                share === null ? "h-full w-1/3 animate-pulse bg-accent" : "h-full bg-accent transition-[width]"
              }
              style={share === null ? undefined : { width: `${share * 100}%` }}
            />
          </div>
          <p className="text-xs text-muted">
            {state.status === "installing"
              ? "Installing…"
              : `Downloading… ${formatBytes(state.received)}${state.total ? ` of ${formatBytes(state.total)}` : ""}`}
          </p>
        </div>
        <div className="flex justify-end px-5 py-3">
          <Button variant="ghost" onClick={onClose}>
            Hide
          </Button>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog open onClose={onClose} title="Updates" description={running}>
      <div className="px-5 py-4 text-sm">
        {state.status === "failed" ? (
          <p className="text-danger">{state.message}</p>
        ) : state.status === "checking" ? (
          <p className="text-muted">Checking for a newer version…</p>
        ) : (
          <p>This is the latest version.</p>
        )}
      </div>
      <div className="flex justify-end gap-2 px-5 py-3">
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
        {state.status !== "checking" && <Button onClick={() => void checkForUpdates()}>Check again</Button>}
      </div>
    </Dialog>
  );
}
