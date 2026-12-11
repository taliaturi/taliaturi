import { open } from "@tauri-apps/plugin-dialog";
import { CircleCheck, FileUp, LoaderCircle } from "lucide-react";
import { useState } from "react";
import { connectionName, useWorkspace } from "../../app/workspace";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { announceChange } from "../../lib/collectionEvents";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService } from "../../services/mongoApiService";
import { groupByCollection, mergeFilters, parseFilterFile, type SharedFilter } from "./filterFile";
import { parseCollectionFilters } from "./savedFilters";

interface ImportFiltersDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  onClose: () => void;
}

// Where the filters of a file go: each to the collection it was exported from, or all to this one.
type Target = "theirs" | "here";

type Phase =
  | { step: "choose" }
  | { step: "review"; path: string; filters: SharedFilter[]; skipped: number }
  | { step: "importing" }
  | { step: "done"; added: number; replaced: number; collections: string[] };

const plural = (count: number, one: string, many: string) => `${count.toLocaleString(LOCALE)} ${count === 1 ? one : many}`;

// Adds the saved filters of a file exported by someone, merging them by name with those already saved.
export function ImportFiltersDialog({ connectionId, database, collection, onClose }: ImportFiltersDialogProps) {
  const workspace = useWorkspace();
  const [phase, setPhase] = useState<Phase>({ step: "choose" });
  const [target, setTarget] = useState<Target>("theirs");
  const [error, setError] = useState<string | null>(null);
  const here = `${database}.${collection}`;

  const handleChoose = async () => {
    setError(null);

    try {
      const path = await open({
        title: "Import saved filters",
        multiple: false,
        directory: false,
        filters: [{ name: "Saved filters", extensions: ["json"] }],
      });
      if (typeof path !== "string") return;

      const parsed = parseFilterFile(await mongoApiService.readFiltersFile(path));
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }

      const groups = [...groupByCollection(parsed.filters).keys()];
      // A file made for one other collection most likely is for this one, e.g. under another name.
      setTarget(groups.length === 1 && groups[0] !== here ? "here" : "theirs");
      setPhase({ step: "review", path, filters: parsed.filters, skipped: parsed.skipped });
    } catch (cause) {
      setError(errorMessage(cause, "Failed to read the file"));
    }
  };

  const handleImport = async (filters: SharedFilter[]) => {
    setError(null);
    setPhase({ step: "importing" });

    const placed = target === "here" ? filters.map((filter) => ({ ...filter, database, collection })) : filters;
    let added = 0;
    let replaced = 0;
    const source = crypto.randomUUID();

    try {
      for (const [, group] of groupByCollection(placed)) {
        const { database: db, collection: coll } = group[0];
        const stored = parseCollectionFilters(await mongoApiService.getCollectionFilters(connectionId, db, coll));
        const merged = mergeFilters(stored.saved, group);

        await mongoApiService.setCollectionFilters(connectionId, db, coll, { ...stored, saved: merged.saved });
        // Open tabs of the collection read their filters again, so that they don't save over these.
        announceChange({ connectionId, database: db, collection: coll }, source, "filters");
        added += merged.added;
        replaced += merged.replaced;
      }

      setPhase({ step: "done", added, replaced, collections: [...groupByCollection(placed).keys()] });
    } catch (cause) {
      setError(errorMessage(cause, "Failed to import the saved filters"));
      setPhase({ step: "choose" });
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Import saved filters"
      description={`Adds the filters of a file exported from Taliaturi to ${connectionName(workspace, connectionId)}. A filter with the same name as one already saved replaces it.`}
    >
      <div className="space-y-4 px-5 py-4 text-xs">
        {phase.step === "choose" && (
          <Button onClick={() => void handleChoose()}>
            <FileUp className="size-3.5" />
            Choose a file…
          </Button>
        )}

        {phase.step === "review" && (
          <>
            <p className="font-mono break-all text-muted">{phase.path}</p>
            <ul className="max-h-56 divide-y overflow-auto rounded-md border">
              {[...groupByCollection(phase.filters)].map(([namespace, group]) => (
                <li key={namespace} className="px-3 py-1.5">
                  <span className="font-mono">{namespace}</span>
                  <span className="ml-2 text-muted">{group.map((filter) => filter.name).join(", ")}</span>
                </li>
              ))}
            </ul>
            {phase.filters.length === 0 && <p className="text-muted">The file holds no saved filters.</p>}
            {phase.skipped > 0 && (
              <p className="text-warning">
                {phase.skipped === 1
                  ? "1 filter is left out, as this version can't read it."
                  : `${phase.skipped.toLocaleString(LOCALE)} filters are left out, as this version can't read them.`}
              </p>
            )}

            {phase.filters.length > 0 && (
              <fieldset className="space-y-1.5">
                <legend className="mb-1.5 text-muted">Where to save them</legend>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="radio"
                    name="import-filters-target"
                    checked={target === "theirs"}
                    onChange={() => setTarget("theirs")}
                    className="accent-[var(--accent)]"
                  />
                  Each in the collection it was exported from
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="radio"
                    name="import-filters-target"
                    checked={target === "here"}
                    onChange={() => setTarget("here")}
                    className="accent-[var(--accent)]"
                  />
                  All in <span className="font-mono">{here}</span>
                </label>
              </fieldset>
            )}
          </>
        )}

        {phase.step === "importing" && (
          <p className="flex items-center gap-1.5 text-muted">
            <LoaderCircle className="size-3.5 animate-spin" />
            Importing…
          </p>
        )}

        {phase.step === "done" && (
          <div className="space-y-1.5" role="status">
            <p className="flex items-center gap-1.5">
              <CircleCheck className="size-4 text-accent" />
              {plural(phase.added, "filter added", "filters added")}
              {phase.replaced > 0 && `, ${plural(phase.replaced, "replaced", "replaced")}`}.
            </p>
            <p className="text-muted">
              In <span className="font-mono">{phase.collections.join(", ")}</span>. They are in each collection's Saved
              menu.
            </p>
          </div>
        )}

        {error && <p className="break-words text-danger">{error}</p>}

        <div className="flex justify-end gap-2 pt-1">
          {phase.step === "done" ? (
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          ) : (
            <>
              <Button type="button" variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              {phase.step === "review" && (
                <Button
                  variant="primary"
                  disabled={phase.filters.length === 0}
                  onClick={() => void handleImport(phase.filters)}
                >
                  Import {plural(phase.filters.length, "filter", "filters")}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
