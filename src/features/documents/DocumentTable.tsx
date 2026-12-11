import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BarChartHorizontal,
  ChevronDown,
  Ellipsis,
  EyeOff,
  GitCompareArrows,
  Pin,
  PinOff,
  RotateCcw,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { IconButton } from "../../components/ui/button";
import { MenuItem } from "../../components/ui/menu-item";
import { Popover, PopoverAnchor, PopoverContent } from "../../components/ui/popover";
import { cn } from "../../lib/cn";
import { displayDate, useDateZone } from "../../lib/dates";
import { classify, summarize, TONE_CLASS } from "../../lib/ejson";
import type { ColumnProfile, EJson } from "../../services/mongoApiService";
import { ColumnProfileStrip, type ProfilePick } from "./ColumnProfile";
import {
  hideColumn,
  moveColumn,
  setPinned,
  setWidth,
  tableFields,
  valueAt,
  visibleColumns,
  type ColumnLayout,
} from "./columns";
import { documentKey, useDocumentActions, type ValueTarget } from "./documentActions";
import type { FieldInfo } from "./filter";

const MAX_COLUMNS = 60;
// Width of the column with the document actions, which stays on the left with the pinned columns.
const ACTIONS_WIDTH = 32;
const DRAG_TYPE = "application/x-taliaturi-column";

// Sticky cells need a background of their own; a hovered row paints its tint over it.
const PINNED_CELL = "sticky z-[5] bg-app group-hover:[background-image:linear-gradient(var(--hover),var(--hover))]";

const widthStyle = (width: number | undefined): CSSProperties | undefined =>
  width === undefined ? undefined : { width, minWidth: width, maxWidth: width };

interface CellProps {
  column: string;
  value: EJson | undefined;
  documentIndex: number;
  width: number | undefined;
  // Offset from the left edge when the column is pinned.
  left: number | undefined;
  lastPinned: boolean;
  // Long values go on several lines instead of being cut.
  wrap: boolean;
  // The cell clicked last, which shows the button to its menu.
  selected: boolean;
  onSelect: () => void;
}

function Cell({ column, value, documentIndex, width, left, lastPinned, wrap, selected, onSelect }: CellProps) {
  const { onValueClick, onValueEdit, readOnly } = useDocumentActions();
  const zone = useDateZone();
  const hint = readOnly ? "Right-click to copy" : "Double-click to edit, right-click for more";
  const pinned = left !== undefined;
  const style = { ...widthStyle(width), ...(pinned ? { left } : undefined) };
  const base = cn(
    "border-r border-b px-2.5",
    width === undefined && "max-w-80",
    pinned && PINNED_CELL,
    lastPinned && "border-r-2",
  );

  if (value === undefined) {
    return <td style={style} className={base} />;
  }

  const classified = classify(value);
  const scalar = classified.kind === "scalar";
  const date = scalar && classified.type === "Date" ? displayDate(classified.text, zone) : null;
  const text = date?.text ?? summarize(classified);
  const target = (element: HTMLElement): ValueTarget => ({
    element,
    value,
    documentIndex,
    field: column,
    location: column,
    arrayElement: false,
  });

  return (
    <td
      style={style}
      tabIndex={0}
      aria-selected={selected}
      title={date ? `${date.hint}. ${hint}` : text.length > 40 ? text.slice(0, 1000) : hint}
      // A click selects the cell, as in a spreadsheet; its actions are a right-click away.
      onClick={onSelect}
      onDoubleClick={(event) => onValueEdit(target(event.currentTarget))}
      onContextMenu={(event) => {
        event.preventDefault();
        onSelect();
        onValueClick(target(event.currentTarget));
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === "F2") {
          event.preventDefault();
          onValueEdit(target(event.currentTarget));
        }
      }}
      className={cn(
        base,
        "cursor-default outline-none",
        !pinned && "relative",
        selected && "shadow-[inset_0_0_0_2px_var(--accent)]",
        wrap ? "py-1 align-top break-words whitespace-pre-wrap" : "truncate",
        scalar ? TONE_CLASS[classified.tone] : "text-subtle",
      )}
    >
      {selected && (
        <button
          type="button"
          title="Actions on this value"
          aria-label="Actions on this value"
          onClick={(event) => {
            event.stopPropagation();
            const cell = event.currentTarget.parentElement;
            if (cell) onValueClick(target(cell));
          }}
          className="absolute top-1/2 right-1 z-[1] flex size-5 -translate-y-1/2 items-center justify-center rounded border bg-panel text-muted hover:text-fg [&_svg]:size-3.5"
        >
          <ChevronDown />
        </button>
      )}
      {wrap ? (
        // At most a few lines: the whole value is one click away, in its menu.
        <span className="line-clamp-6">{text.length > 2000 ? `${text.slice(0, 2000)}…` : text}</span>
      ) : text.length > 300 ? (
        `${text.slice(0, 300)}…`
      ) : (
        text
      )}
    </td>
  );
}

// A column name, with the path to a nested field dimmed.
function ColumnName({ column }: { column: string }) {
  const dot = column.lastIndexOf(".");

  return (
    <span className="truncate">
      {dot > 0 && <span className="text-subtle">{column.slice(0, dot + 1)}</span>}
      {column.slice(dot + 1)}
    </span>
  );
}

interface ColumnMenuProps {
  element: HTMLElement;
  column: string;
  layout: ColumnLayout;
  columns: string[];
  onLayoutChange: (layout: ColumnLayout) => void;
  onClose: () => void;
}

function ColumnMenu({ element, column, layout, columns, onLayoutChange, onClose }: ColumnMenuProps) {
  const { sort, onToggleSort, onDistribution, readOnly } = useDocumentActions();
  const index = columns.indexOf(column);
  const pinned = layout.pinned.includes(column);
  // Moving only within the pinned columns, or within the others, as pinned ones always come first.
  const sameGroup = (other: string | undefined) => other !== undefined && layout.pinned.includes(other) === pinned;
  const previous = columns[index - 1];
  const next = columns[index + 1];

  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverAnchor virtualRef={{ current: element }} />
      <PopoverContent role="menu" className="w-52 p-1">
        <p className="truncate px-2 py-1 font-mono text-xs text-subtle">{column}</p>
        {sort?.field !== column || sort.direction === -1 ? (
          <MenuItem icon={<ArrowUp />} onSelect={run(() => onToggleSort(column))}>
            {sort?.field === column ? "Stop sorting" : "Sort ascending"}
          </MenuItem>
        ) : (
          <MenuItem icon={<ArrowDown />} onSelect={run(() => onToggleSort(column))}>
            Sort descending
          </MenuItem>
        )}
        {!readOnly && (
          <MenuItem icon={<BarChartHorizontal />} onSelect={run(() => onDistribution(column))}>
            Value distribution
          </MenuItem>
        )}
        <div className="my-1 border-t" />
        <MenuItem
          icon={pinned ? <PinOff /> : <Pin />}
          onSelect={run(() => onLayoutChange(setPinned(layout, column, !pinned)))}
        >
          {pinned ? "Unpin" : "Pin to the left"}
        </MenuItem>
        {sameGroup(previous) && (
          <MenuItem
            icon={<ArrowLeft />}
            onSelect={run(() => onLayoutChange(moveColumn(layout, columns, column, previous)))}
          >
            Move left
          </MenuItem>
        )}
        {sameGroup(next) && (
          <MenuItem
            icon={<ArrowRight />}
            onSelect={run(() => onLayoutChange(moveColumn(layout, columns, column, columns[index + 2] ?? null)))}
          >
            Move right
          </MenuItem>
        )}
        {layout.widths[column] !== undefined && (
          <MenuItem icon={<RotateCcw />} onSelect={run(() => onLayoutChange(setWidth(layout, column, null)))}>
            Reset width
          </MenuItem>
        )}
        <div className="my-1 border-t" />
        <MenuItem icon={<EyeOff />} onSelect={run(() => onLayoutChange(hideColumn(layout, column)))}>
          Hide column
        </MenuItem>
      </PopoverContent>
    </Popover>
  );
}

interface DocumentTableProps {
  documents: { [key: string]: EJson }[];
  // Fields known for the collection, which make the columns.
  fields: FieldInfo[];
  layout: ColumnLayout;
  onLayoutChange: (layout: ColumnLayout) => void;
  wrap: boolean;
  // Called when a cell is selected, saying whether it holds an object or an array.
  onSelectCell?: (documentIndex: number, column: string, composite: boolean) => void;
  // The document shown in the details panel, marked in the table.
  detailsKey?: string | null;
  // How each column's values spread, shown under its name, by path; null when not shown.
  profiles?: Map<string, ColumnProfile> | null;
  // The columns shown, so that their profiles can be read.
  onColumnsShown?: (columns: string[]) => void;
  // A value or a band of a column's profile was clicked: filter to it.
  onPickProfile?: (column: string, pick: ProfilePick) => void;
}

export function DocumentTable({
  documents,
  fields,
  layout,
  onLayoutChange,
  wrap,
  onSelectCell,
  detailsKey,
  profiles,
  onColumnsShown,
  onPickProfile,
}: DocumentTableProps) {
  const { sort, onToggleSort, onDocumentMenu, isMarked } = useDocumentActions();
  // The selected cell, as its document's key and its column.
  const [selected, setSelected] = useState<string | null>(null);
  const [menu, setMenu] = useState<{
    column: string;
    element: HTMLElement;
  } | null>(null);
  // Where a dragged column would land: before `column`, or at the end when it is null.
  const [drop, setDrop] = useState<{
    before: string | null;
    over: string;
  } | null>(null);
  const dragged = useRef<string | null>(null);
  // Width of a column while its edge is being dragged, saved when the drag ends.
  const [resizing, setResizing] = useState<{
    column: string;
    width: number;
  } | null>(null);

  const allColumns = useMemo(() => visibleColumns(layout, tableFields(fields, documents)), [layout, fields, documents]);
  const columns = allColumns.slice(0, MAX_COLUMNS);
  const pinned = columns.filter((column) => layout.pinned.includes(column));
  const shownKey = columns.join("\n");
  useEffect(() => {
    if (shownKey) onColumnsShown?.(shownKey.split("\n"));
  }, [shownKey, onColumnsShown]);
  const widthOf = (column: string) => (resizing?.column === column ? resizing.width : layout.widths[column]);

  // Pinned columns stick at the sum of the widths before them, which only the browser knows.
  const headers = useRef(new Map<string, HTMLElement>());
  const [offsets, setOffsets] = useState<number[]>([]);
  const pinnedKey = pinned.join("\n");

  const measure = useCallback(() => {
    let left = ACTIONS_WIDTH;
    const next = pinnedKey
      ? pinnedKey.split("\n").map((column) => {
          const offset = left;
          left += headers.current.get(column)?.getBoundingClientRect().width ?? 0;
          return offset;
        })
      : [];

    setOffsets((current) =>
      current.length === next.length && current.every((x, i) => x === next[i]) ? current : next,
    );
  }, [pinnedKey]);

  useLayoutEffect(() => {
    measure();
    if (!pinnedKey || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(measure);
    for (const column of pinnedKey.split("\n")) {
      const header = headers.current.get(column);
      if (header) observer.observe(header);
    }

    return () => observer.disconnect();
  }, [measure, pinnedKey, documents]);

  const leftOf = (column: string): number | undefined => {
    const index = pinned.indexOf(column);
    return index < 0 ? undefined : (offsets[index] ?? ACTIONS_WIDTH);
  };
  const lastPinned = pinned[pinned.length - 1];

  const startResize = (column: string, event: React.PointerEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    const header = headers.current.get(column);
    const start = event.clientX;
    const startWidth = header?.getBoundingClientRect().width ?? 160;
    let width = startWidth;

    handle.setPointerCapture(event.pointerId);
    const onMove = (move: PointerEvent) => {
      width = Math.max(48, startWidth + move.clientX - start);
      setResizing({ column, width });
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      setResizing(null);
      if (width !== startWidth) onLayoutChange(setWidth(layout, column, width));
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  };

  const dropTarget = (column: string, event: React.DragEvent<HTMLElement>): string | null => {
    const box = event.currentTarget.getBoundingClientRect();
    const index = columns.indexOf(column);
    return event.clientX < box.left + box.width / 2 ? column : (columns[index + 1] ?? null);
  };

  return (
    <div>
      <table className="border-separate border-spacing-0 font-mono text-xs whitespace-nowrap">
        <thead>
          <tr>
            <th
              style={{ left: 0, width: ACTIONS_WIDTH, minWidth: ACTIONS_WIDTH }}
              className={cn("sticky top-0 z-20 border-r border-b bg-panel", profiles ? "h-11" : "h-7")}
            />
            {columns.map((column) => {
              const left = leftOf(column);
              const sorted = sort?.field === column;
              const dropping = drop?.over === column;

              return (
                <th
                  key={column}
                  ref={(element) => {
                    if (element) headers.current.set(column, element);
                    else headers.current.delete(column);
                  }}
                  aria-sort={!sorted ? "none" : sort?.direction === 1 ? "ascending" : "descending"}
                  style={{
                    ...widthStyle(widthOf(column)),
                    ...(left !== undefined ? { left } : undefined),
                  }}
                  draggable
                  onDragStart={(event) => {
                    dragged.current = column;
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(DRAG_TYPE, column);
                  }}
                  onDragOver={(event) => {
                    if (!dragged.current) return;
                    event.preventDefault();
                    const before = dropTarget(column, event);
                    if (drop?.before !== before || drop?.over !== column) setDrop({ before, over: column });
                  }}
                  onDragLeave={() => drop?.over === column && setDrop(null)}
                  onDrop={(event) => {
                    event.preventDefault();
                    const moving = dragged.current;
                    const before = dropTarget(column, event);
                    setDrop(null);
                    dragged.current = null;
                    if (moving && moving !== before) onLayoutChange(moveColumn(layout, columns, moving, before));
                  }}
                  onDragEnd={() => {
                    dragged.current = null;
                    setDrop(null);
                  }}
                  className={cn(
                    "group/header sticky top-0 border-r border-b bg-panel p-0 text-left align-top font-medium text-muted",
                    profiles ? "h-11" : "h-7",
                    widthOf(column) === undefined && "max-w-80",
                    left !== undefined ? "z-20" : "z-10",
                    column === lastPinned && "border-r-2",
                    dropping && drop?.before === column && "shadow-[inset_2px_0_0_var(--accent)]",
                    dropping && drop?.before !== column && "shadow-[inset_-2px_0_0_var(--accent)]",
                  )}
                >
                  <div className={cn("relative flex items-center", profiles ? "h-7" : "h-full")}>
                    <button
                      type="button"
                      title="Sort by this field. Drag to move the column."
                      onClick={() => onToggleSort(column)}
                      className="flex h-full min-w-0 flex-1 items-center gap-1 pr-1 pl-2.5 hover:text-fg"
                    >
                      {left !== undefined && <Pin className="size-3 shrink-0 text-subtle" />}
                      <ColumnName column={column} />
                      {sorted &&
                        (sort?.direction === 1 ? (
                          <ArrowUp className="size-3 shrink-0 text-accent" />
                        ) : (
                          <ArrowDown className="size-3 shrink-0 text-accent" />
                        ))}
                    </button>
                    <button
                      type="button"
                      aria-label={`Column ${column} options`}
                      title="Column options"
                      onClick={(event) => setMenu({ column, element: event.currentTarget })}
                      className={cn(
                        "mr-1.5 flex size-5 shrink-0 items-center justify-center rounded hover:bg-hover hover:text-fg",
                        menu?.column === column
                          ? "opacity-100"
                          : "opacity-0 group-hover/header:opacity-100 focus-visible:opacity-100",
                      )}
                    >
                      <ChevronDown className="size-3.5" />
                    </button>
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={`Resize column ${column}`}
                      title="Drag to resize. Double-click to fit the content."
                      draggable={false}
                      onDragStart={(event) => event.preventDefault()}
                      onPointerDown={(event) => startResize(column, event)}
                      onDoubleClick={() => onLayoutChange(setWidth(layout, column, null))}
                      className="absolute top-0 -right-1 z-10 h-full w-2 cursor-col-resize hover:bg-accent/40"
                    />
                  </div>
                  {profiles?.get(column) && (
                    <ColumnProfileStrip
                      profile={profiles.get(column)!}
                      onPick={(pick) => onPickProfile?.(column, pick)}
                    />
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {documents.map((document, index) => {
            const marked = isMarked(document);
            const key = documentKey(document, index);

            return (
              <tr
                key={key}
                data-document-index={index}
                className={cn("group h-7 hover:bg-hover", (marked || key === detailsKey) && "bg-selected")}
              >
                <td
                  style={{
                    left: 0,
                    width: ACTIONS_WIDTH,
                    minWidth: ACTIONS_WIDTH,
                  }}
                  className={cn(
                    "border-r border-b px-1",
                    PINNED_CELL,
                    marked && "shadow-[inset_2px_0_0_var(--accent)]",
                  )}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    onDocumentMenu({ element: event.currentTarget, documentIndex: index });
                  }}
                >
                  <IconButton
                    label={marked ? "Document actions (marked for comparison)" : "Document actions"}
                    className={cn(
                      "size-5",
                      marked ? "text-accent" : "opacity-50 group-hover:opacity-100 focus-visible:opacity-100",
                    )}
                    onClick={(event) =>
                      onDocumentMenu({
                        element: event.currentTarget,
                        documentIndex: index,
                      })
                    }
                  >
                    {marked ? <GitCompareArrows /> : <Ellipsis />}
                  </IconButton>
                </td>
                {columns.map((column) => {
                  const value = column in document ? document[column] : valueAt(document, column);
                  return (
                    <Cell
                      key={column}
                      column={column}
                      value={value}
                      documentIndex={index}
                      width={widthOf(column)}
                      left={leftOf(column)}
                      lastPinned={column === lastPinned}
                      wrap={wrap}
                      selected={selected === `${key}\n${column}`}
                      onSelect={() => {
                        setSelected(`${key}\n${column}`);
                        onSelectCell?.(index, column, value !== undefined && classify(value).kind !== "scalar");
                      }}
                    />
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      {allColumns.length > MAX_COLUMNS && (
        <p className="p-3 text-xs text-subtle">
          Showing the first {MAX_COLUMNS} of {allColumns.length} columns. Hide some with Columns, or use the list view.
        </p>
      )}

      {menu && (
        <ColumnMenu
          key={menu.column}
          element={menu.element}
          column={menu.column}
          layout={layout}
          columns={columns}
          onLayoutChange={onLayoutChange}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
