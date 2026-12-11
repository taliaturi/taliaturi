import { Columns3, Pin, PinOff, RotateCcw } from "lucide-react";
import { useMemo, useState } from "react";
import { Input } from "../../components/ui/field";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover";
import { cn } from "../../lib/cn";
import type { EJson } from "../../services/mongoApiService";
import {
  columnFields,
  EMPTY_LAYOUT,
  hideColumn,
  isEmptyLayout,
  setPinned,
  showColumn,
  tableFields,
  topLevelFields,
  visibleColumns,
  type ColumnLayout,
} from "./columns";
import type { FieldInfo } from "./filter";

interface ColumnsMenuProps {
  documents: { [key: string]: EJson }[];
  // Fields known for the collection, nested ones included.
  fields: FieldInfo[];
  layout: ColumnLayout;
  onLayoutChange: (layout: ColumnLayout) => void;
}

// Chooses the columns of the table: which fields, nested ones included, and which stay pinned.
export function ColumnsMenu({ documents, fields, layout, onLayoutChange }: ColumnsMenuProps) {
  const [search, setSearch] = useState("");
  const visible = useMemo(() => visibleColumns(layout, tableFields(fields, documents)), [layout, fields, documents]);

  // Shown columns first, in their order, then every other field alphabetically.
  const choices = useMemo(() => {
    const shown = new Set(visible);
    const others = new Set([...layout.order, ...layout.hidden, ...columnFields(fields), ...topLevelFields(documents)]);
    return [...visible, ...[...others].filter((field) => !shown.has(field)).sort((a, b) => a.localeCompare(b))];
  }, [visible, layout, fields, documents]);

  const needle = search.trim().toLowerCase();
  const matching = needle ? choices.filter((field) => field.toLowerCase().includes(needle)) : choices;

  return (
    <Popover onOpenChange={(open) => !open && setSearch("")}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="Choose, pin and order the columns of the table"
          className={cn(
            "flex h-6 shrink-0 items-center gap-1 rounded border px-1.5 hover:bg-hover hover:text-fg @min-[62rem]:mr-2",
            !isEmptyLayout(layout) && "text-fg",
          )}
        >
          <Columns3 className="size-3.5" />
          <span className="hidden @min-[62rem]:inline">Columns</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex max-h-[min(28rem,70vh)] w-72 flex-col text-xs">
        <div className="border-b p-2">
          <Input
            autoFocus
            aria-label="Find a field"
            placeholder="Find a field…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="h-7 text-xs"
          />
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto p-1">
          {matching.map((field) => {
            const shown = visible.includes(field);
            const pinned = layout.pinned.includes(field);

            return (
              <li key={field} className="group flex h-7 items-center gap-2 rounded px-2 hover:bg-hover">
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={shown}
                    onChange={() => onLayoutChange(shown ? hideColumn(layout, field) : showColumn(layout, visible, field))}
                    className="accent-[var(--accent)]"
                  />
                  <span className="truncate font-mono">{field}</span>
                </label>
                {shown && (
                  <button
                    type="button"
                    aria-label={pinned ? `Unpin ${field}` : `Pin ${field}`}
                    aria-pressed={pinned}
                    title={pinned ? "Unpin" : "Pin to the left"}
                    onClick={() => onLayoutChange(setPinned(layout, field, !pinned))}
                    className={cn(
                      "flex size-5 shrink-0 items-center justify-center rounded hover:bg-hover hover:text-fg [&_svg]:size-3.5",
                      pinned
                        ? "text-accent"
                        : "text-subtle opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                    )}
                  >
                    {pinned ? <PinOff /> : <Pin />}
                  </button>
                )}
              </li>
            );
          })}
          {matching.length === 0 && <li className="px-2 py-1.5 text-muted">No field matches.</li>}
        </ul>
        <div className="flex items-center justify-between gap-2 border-t px-3 py-2 text-subtle">
          <span>Drag headers to reorder.</span>
          <button
            type="button"
            disabled={isEmptyLayout(layout)}
            onClick={() => onLayoutChange(EMPTY_LAYOUT)}
            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-muted hover:bg-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent"
          >
            <RotateCcw className="size-3" />
            Reset
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
