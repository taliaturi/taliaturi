import type { ReactNode } from "react";
import { Dialog } from "../components/ui/dialog";
import { cn } from "../lib/cn";
import { setDateZone, useDateZone } from "../lib/dates";
import { setDensity, useDensity } from "../lib/density";
import type { Theme } from "../lib/theme";
import { currentZoom, setZoomLevel, ZOOM_LEVELS } from "../lib/zoom";
import { setReopenTabs, useReopenTabsSetting } from "../features/explorer/reopenTabs";
import { setPreviewWrites, usePreviewWrites } from "../features/shell/dryRun";
import { setColumnProfiles, useColumnProfilesSetting } from "../features/documents/ColumnProfile";
import { useAppVersion } from "../features/updates/UpdateDialog";
import { checkForUpdates, setCheckAtStartup, useCheckAtStartup, useUpdateState } from "../features/updates/updates";
import { Button } from "../components/ui/button";
import { useEffect, useState } from "react";

interface SettingsDialogProps {
  theme: Theme;
  onToggleTheme: () => void;
  // Opens the newer version found, with what changed and installing it.
  onShowUpdate: () => void;
  onClose: () => void;
}

// What can be done from the keyboard, as listed in the settings.
const SHORTCUTS: [string, string][] = [
  ["Ctrl K", "Commands, collections and saved filters"],
  ["Ctrl ,", "Settings"],
  ["Ctrl F", "Search all fields of the documents"],
  ["F5", "Refresh the documents"],
  ["Ctrl Z", "Undo the latest change to the documents"],
  ["Ctrl Y or Ctrl Shift Z", "Redo the latest change undone"],
  ["Del", "Delete the document of the selected cell or value"],
  ["Enter, F2 or double-click", "Edit the selected value"],
  ["Ctrl Enter", "Save, insert or run what is being written"],
  ["Esc", "Cancel an edit, close a menu or a dialog"],
  ["Ctrl W", "Close the tab"],
  ["Ctrl B", "Hide or show the sidebar"],
  ["↑ ↓ → ←", "Move in the sidebar, open and close"],
  ["Ctrl + / Ctrl − / Ctrl 0", "Bigger, smaller, normal size"],
];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-xs font-semibold tracking-wide text-muted uppercase">{title}</h3>
      {children}
    </section>
  );
}

// A choice among a few options, shown side by side.
function Choice<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span>{label}</span>
      <div role="radiogroup" aria-label={label} className="flex shrink-0 rounded-md border p-0.5 text-xs">
        {options.map((option) => (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={option.value === value}
            onClick={() => onChange(option.value)}
            className={cn(
              "h-6 rounded px-2.5",
              option.value === value ? "bg-selected text-fg" : "text-muted hover:text-fg",
            )}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// Where checking for updates stands, in a few words.
function updateStatus(state: ReturnType<typeof useUpdateState>): string {
  switch (state.status) {
    case "checking":
      return "Checking…";
    case "current":
      return "This is the latest version.";
    case "failed":
      return state.message;
    case "idle":
      return "";
    default:
      return `Version ${state.version} is available.`;
  }
}

export function SettingsDialog({ theme, onToggleTheme, onShowUpdate, onClose }: SettingsDialogProps) {
  const zone = useDateZone();
  const density = useDensity();
  const reopenTabs = useReopenTabsSetting();
  const previewing = usePreviewWrites();
  const columnProfiles = useColumnProfilesSetting();
  const checkAtStartup = useCheckAtStartup();
  const update = useUpdateState();
  const version = useAppVersion();
  const newer = update.status === "available" || update.status === "downloading" || update.status === "installing";
  const [zoom, setZoom] = useState(currentZoom);
  const [licencesOpen, setLicencesOpen] = useState(false);

  return (
    <Dialog open onClose={onClose} title="Settings" description="Kept on this computer, for every connection.">
      <div className="max-h-[70vh] space-y-5 overflow-y-auto px-5 py-4">
        <Section title="Appearance">
          <Choice
            label="Theme"
            value={theme}
            options={[
              { value: "dark", label: "Dark" },
              { value: "light", label: "Light" },
            ]}
            onChange={(next) => next !== theme && onToggleTheme()}
          />
          <div className="flex items-center justify-between gap-4">
            <label htmlFor="settings-zoom">Size of everything</label>
            <select
              id="settings-zoom"
              value={zoom}
              onChange={(event) => {
                const next = Number(event.target.value);
                setZoomLevel(next);
                setZoom(next);
              }}
              className="h-7 rounded-md border bg-app px-2 text-xs text-fg"
            >
              {ZOOM_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {Math.round(level * 100)}%{level === 1 ? " (normal)" : ""}
                </option>
              ))}
            </select>
          </div>
        </Section>

        <Section title="Documents">
          <Choice
            label="List of documents"
            value={density}
            options={[
              { value: "comfortable", label: "Comfortable" },
              { value: "compact", label: "Compact" },
            ]}
            onChange={setDensity}
          />
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5 size-3.5 accent-[var(--accent)]"
              checked={columnProfiles}
              onChange={(event) => setColumnProfiles(event.target.checked)}
            />
            <span>
              Show how each column's values spread, in the table's headers
              <span className="block text-xs text-subtle">
                From a sample of the documents of the filter: how many have the field, its types, and its values.
              </span>
            </span>
          </label>
        </Section>

        <Section title="Shell">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5 size-3.5 accent-[var(--accent)]"
              checked={previewing}
              onChange={(event) => setPreviewWrites(event.target.checked)}
            />
            <span>
              Show what a write would do before running it
              <span className="block text-xs text-subtle">
                How many documents it would change or delete, and the first ones before and after. Nothing is written
                until you run it.
              </span>
            </span>
          </label>
        </Section>

        <Section title="Dates">
          <Choice
            label="Show dates in"
            value={zone}
            options={[
              { value: "local", label: "Local time" },
              { value: "utc", label: "UTC" },
            ]}
            onChange={setDateZone}
          />
          <p className="text-xs text-subtle">
            Either way, hovering a date shows it in the other, and dates are written and filtered exactly.
          </p>
        </Section>

        <Section title="Startup">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5 size-3.5 accent-[var(--accent)]"
              checked={reopenTabs}
              onChange={(event) => setReopenTabs(event.target.checked)}
            />
            <span>
              Reopen the tabs that were open
              <span className="block text-xs text-subtle">
                Connects to their connections. Filters are not brought back.
              </span>
            </span>
          </label>
        </Section>

        <Section title="Updates">
          <div className="flex items-center justify-between gap-4">
            <span className="min-w-0">
              {version ? `Taliaturi ${version}` : "Taliaturi"}
              <span className={cn("block text-xs", update.status === "failed" ? "text-danger" : "text-subtle")}>
                {updateStatus(update)}
              </span>
            </span>
            {newer ? (
              <Button variant="primary" className="shrink-0" onClick={onShowUpdate}>
                See what's new
              </Button>
            ) : (
              <Button className="shrink-0" disabled={update.status === "checking"} onClick={() => void checkForUpdates()}>
                Check now
              </Button>
            )}
          </div>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5 size-3.5 accent-[var(--accent)]"
              checked={checkAtStartup}
              onChange={(event) => setCheckAtStartup(event.target.checked)}
            />
            <span>
              Check for updates at startup
              <span className="block text-xs text-subtle">Nothing is installed without asking.</span>
            </span>
          </label>
        </Section>

        <Section title="Keyboard">
          <table className="w-full text-xs">
            <tbody>
              {SHORTCUTS.map(([keys, what]) => (
                <tr key={keys} className="border-b last:border-b-0">
                  <td className="py-1.5 pr-4 whitespace-nowrap">
                    <kbd className="rounded border bg-app px-1.5 py-px font-sans">{keys}</kbd>
                  </td>
                  <td className="py-1.5 text-muted">{what}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>

        <Section title="About">
          <div className="flex items-center justify-between gap-4">
            <span className="min-w-0">
              Free software under the GNU General Public License, version 3
              <span className="block text-xs text-subtle">Built with software from other projects, under their licences.</span>
            </span>
            <Button className="shrink-0" onClick={() => setLicencesOpen(true)}>
              Third-party licences
            </Button>
          </div>
        </Section>
      </div>
      {licencesOpen && <LicencesDialog onClose={() => setLicencesOpen(false)} />}
    </Dialog>
  );
}

// The licences of what the application is built with, written at build time by scripts/licenses.mjs.
function LicencesDialog({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    import("../generated/third-party-licenses.txt?raw")
      .then((module) => setText(module.default))
      .catch(() => setText("The licences are added when the application is built (npm run build)."));
  }, []);

  return (
    <Dialog open onClose={onClose} title="Third-party licences" description="The software Taliaturi is built with." wide>
      <pre className="h-[60vh] overflow-auto px-5 py-4 font-mono text-xs whitespace-pre-wrap text-muted">
        {text ?? "Loading…"}
      </pre>
    </Dialog>
  );
}
