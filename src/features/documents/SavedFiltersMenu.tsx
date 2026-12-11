import { Bookmark, Download, MessageCircleQuestion, Trash2, Upload } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { Input } from "../../components/ui/field";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover";
import { ANY_FIELD, OPERATOR_LABEL } from "./filter";
import { askableConditions, defaultLabel, hasAsks, setAsks, type ConditionKey } from "./filterParameters";
import { describeState, type CollectionFilters, type FilterState } from "./savedFilters";

interface SavedFiltersMenuProps {
  filters: CollectionFilters;
  // The filter on screen, or null when there is nothing to save.
  current: FilterState | null;
  // Why saved filters are unavailable, when they could not be loaded or stored.
  error: string | null;
  // The name is that of the saved filter, absent for a recent one.
  onApply: (state: FilterState, name?: string) => void;
  onSave: (name: string, state: FilterState) => void;
  onDelete: (id: string) => void;
  onExport: () => void;
  onImport: () => void;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t py-1.5">
      <h3 className="px-3 py-1 text-xs font-semibold tracking-wide text-subtle uppercase">{title}</h3>
      {children}
    </section>
  );
}

const entryClass = "min-w-0 flex-1 rounded px-2 py-1 text-left hover:bg-hover focus-visible:bg-hover";

export function SavedFiltersMenu({
  filters,
  current,
  error,
  onApply,
  onSave,
  onDelete,
  onExport,
  onImport,
}: SavedFiltersMenuProps) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  // Conditions whose value is asked for each time, with the name to ask by; for the filter in `askedFor`.
  const [asks, setAsksDraft] = useState<{ askedFor: string; labels: Record<ConditionKey, string> }>({
    askedFor: "",
    labels: {},
  });

  // The choices belong to the filter they were made on; a different filter starts without any.
  const currentKey = current ? JSON.stringify(current) : "";
  const labels = asks.askedFor === currentKey ? asks.labels : {};
  const askable = current ? askableConditions(current) : [];

  const setLabel = (key: ConditionKey, label: string | null) => {
    const next = { ...labels };
    if (label === null) delete next[key];
    else next[key] = label;
    setAsksDraft({ askedFor: currentKey, labels: next });
  };

  const apply = (state: FilterState, filterName?: string) => {
    setOpen(false);
    onApply(state, filterName);
  };

  const handleSave = (event: FormEvent) => {
    event.preventDefault();

    if (name.trim() && current) {
      onSave(name.trim(), setAsks(current, labels));
      setName("");
      setAsksDraft({ askedFor: "", labels: {} });
    }
  };

  const replaces = filters.saved.some((filter) => filter.name.toLowerCase() === name.trim().toLowerCase());

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" className="h-7 shrink-0 px-2 text-xs" title="Saved and recent filters">
          <Bookmark className="size-3.5" />
          Saved
          {filters.saved.length > 0 && <span className="text-subtle">{filters.saved.length}</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-[70vh] w-96 overflow-y-auto">
        {error && <p className="px-3 pt-3 text-xs break-words text-danger">{error}</p>}

        {current ? (
          <form onSubmit={handleSave} className="space-y-1.5 p-3">
            <div className="flex gap-2">
              <Input
                aria-label="Name for the current filter"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Name the current filter…"
                className="min-w-0 flex-1"
              />
              <Button type="submit" variant="primary" disabled={!name.trim() || error !== null}>
                {replaces ? "Replace" : "Save"}
              </Button>
            </div>
            <p className="truncate font-mono text-xs text-subtle" title={describeState(current)}>
              {describeState(current)}
            </p>
            {askable.length > 0 && (
              <fieldset className="space-y-1 pt-1 text-xs">
                <legend className="mb-1 text-muted">Ask for these values each time it is applied</legend>
                {askable.map(({ key, condition }) => (
                  <div key={key} className="flex items-center gap-2">
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={key in labels}
                        onChange={(event) => setLabel(key, event.target.checked ? defaultLabel(condition.field) : null)}
                        className="accent-[var(--accent)]"
                      />
                      <span className="truncate font-mono">
                        {condition.field === ANY_FIELD ? "any field" : condition.field}{" "}
                        <span className="text-muted">{OPERATOR_LABEL[condition.operator]}</span> ?
                      </span>
                    </label>
                    {key in labels && (
                      <Input
                        aria-label={`Name to ask for ${condition.field} by`}
                        value={labels[key]}
                        onChange={(event) => setLabel(key, event.target.value)}
                        className="h-6 w-28 text-xs"
                      />
                    )}
                  </div>
                ))}
              </fieldset>
            )}
          </form>
        ) : (
          <p className="p-3 text-xs text-muted">Add a filter or a sort to save it here.</p>
        )}

        {filters.saved.length > 0 && (
          <Section title="Saved">
            {filters.saved.map((filter) => (
              <div key={filter.id} className="group flex items-center gap-1 px-1">
                <button type="button" className={entryClass} onClick={() => apply(filter.state, filter.name)}>
                  <span className="flex items-center gap-1 truncate text-[13px]">
                    {filter.name}
                    {hasAsks(filter.state) && (
                      <MessageCircleQuestion className="size-3 shrink-0 text-subtle" aria-label="Asks for values" />
                    )}
                  </span>
                  <span className="block truncate font-mono text-xs text-subtle">{describeState(filter.state)}</span>
                </button>
                <IconButton
                  label={`Delete saved filter ${filter.name}`}
                  className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                  onClick={() => onDelete(filter.id)}
                >
                  <Trash2 />
                </IconButton>
              </div>
            ))}
          </Section>
        )}

        {filters.recent.length > 0 && (
          <Section title="Recent">
            {filters.recent.map((state, index) => (
              <div key={index} className="flex px-1">
                <button type="button" className={entryClass} onClick={() => apply(state)}>
                  <span className="block truncate font-mono text-xs text-muted">{describeState(state)}</span>
                </button>
              </div>
            ))}
          </Section>
        )}

        <div className="flex gap-1 border-t p-1.5">
          <Button
            variant="ghost"
            className="h-7 flex-1 px-2 text-xs"
            disabled={error !== null}
            onClick={() => {
              setOpen(false);
              onImport();
            }}
          >
            <Upload className="size-3.5" />
            Import…
          </Button>
          <Button
            variant="ghost"
            className="h-7 flex-1 px-2 text-xs"
            onClick={() => {
              setOpen(false);
              onExport();
            }}
          >
            <Download className="size-3.5" />
            Export…
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
