import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUpToLine,
  ArrowUp,
  ArrowUpRight,
  BarChartHorizontal,
  Clock,
  Copy,
  Filter,
  FilterX,
  Link,
  Maximize2,
  Pencil,
  Plus,
  TextCursorInput,
  Trash2,
} from "lucide-react";
import { MenuItem } from "../../components/ui/menu-item";
import { Popover, PopoverAnchor, PopoverContent } from "../../components/ui/popover";
import { setDateZone, useDateZone } from "../../lib/dates";
import { classify } from "../../lib/ejson";
import type { EJson } from "../../services/mongoApiService";
import type { ValueTarget } from "./documentActions";
import { ChipValue } from "./FilterBar";
import { kindOfValue, OPERATOR_LABEL, type Operator } from "./filter";

interface ValueMenuProps {
  target: ValueTarget;
  onClose: () => void;
  // Absent when the value can't be edited.
  onEdit?: () => void;
  // Adds a field to an object or an item to an array; absent when it can't be changed.
  onAddInside?: () => void;
  // Edits the document in place with an empty field (or item) right before or after this value.
  onInsertBeside?: (position: "before" | "after") => void;
  // Absent when the field can't be renamed.
  onRename?: () => void;
  // Absent when the field can't be removed.
  onRemove?: () => void;
  onFilter: (field: string, operator: Operator, value: EJson) => void;
  onSort: (field: string, direction: 1 | -1) => void;
  // Shows how the field's values are spread over the documents of the filter.
  onDistribution: (field: string) => void;
  // Present for values that refer to another document.
  onFollow?: () => void;
  // Present for a document's own _id.
  onFindReferrers?: () => void;
  // Shows the whole value, decoded when it can be.
  onView: () => void;
}

const RANGE: Operator[] = ["gt", "gte", "lt", "lte"];

export function ValueMenu({
  target,
  onClose,
  onEdit,
  onAddInside,
  onInsertBeside,
  onRename,
  onRemove,
  onFilter,
  onSort,
  onDistribution,
  onFollow,
  onFindReferrers,
  onView,
}: ValueMenuProps) {
  const zone = useDateZone();
  const { element, field, value } = target;
  const classified = classify(value);
  // Filtering and sorting are offered on single values; a whole object or array rarely matches anything else.
  const scalar = classified.kind === "scalar";
  const kind = kindOfValue(value);
  const ranged = kind === "number" || kind === "date";
  const removeLabel = target.arrayElement ? "Remove item" : "Remove field";

  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  const filterItem = (operator: Operator) => (
    <MenuItem
      key={operator}
      icon={operator === "ne" ? <FilterX /> : <Filter />}
      onSelect={run(() => onFilter(field, operator, value))}
    >
      <span className="text-muted">{OPERATOR_LABEL[operator]}</span>
      <span className="truncate font-mono">
        <ChipValue value={value} />
      </span>
    </MenuItem>
  );

  const handleCopy = () => {
    void navigator.clipboard
      .writeText(classified.kind === "scalar" ? classified.text : JSON.stringify(value, null, 2))
      .catch(() => {
        // Clipboard access can be denied; nothing useful to do about it here.
      });
  };

  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverAnchor virtualRef={{ current: element }} />
      <PopoverContent role="menu" className="w-64 p-1">
        <p className="truncate px-2 py-1 font-mono text-xs text-subtle">{target.location}</p>
        {(onFollow || onFindReferrers) && (
          <>
            {onFollow && (
              <MenuItem icon={<ArrowUpRight />} onSelect={run(onFollow)}>
                Open the document it refers to
              </MenuItem>
            )}
            {onFindReferrers && (
              <MenuItem icon={<Link />} onSelect={run(onFindReferrers)}>
                Find documents referring to it
              </MenuItem>
            )}
            <div className="my-1 border-t" />
          </>
        )}
        {(onEdit || onAddInside || onInsertBeside) && (
          <>
            {onInsertBeside && (
              <>
                {/* Nothing goes before a document's _id. */}
                {target.location !== "_id" && (
                  <MenuItem icon={<ArrowUpToLine />} onSelect={run(() => onInsertBeside("before"))}>
                    {target.arrayElement ? "Insert item above" : "Insert field above"}
                  </MenuItem>
                )}
                <MenuItem icon={<ArrowDownToLine />} onSelect={run(() => onInsertBeside("after"))}>
                  {target.arrayElement ? "Insert item below" : "Insert field below"}
                </MenuItem>
              </>
            )}
            {onAddInside && (
              <MenuItem icon={<Plus />} onSelect={run(onAddInside)}>
                {classified.kind === "array" ? "Add item inside…" : "Add field inside…"}
              </MenuItem>
            )}
            {onEdit && (
              <MenuItem icon={<Pencil />} onSelect={run(onEdit)}>
                {scalar ? "Edit value" : classified.kind === "array" ? "Edit items…" : "Edit fields…"}
                {scalar && <span className="text-subtle">double-click</span>}
              </MenuItem>
            )}
            <div className="my-1 border-t" />
          </>
        )}
        {scalar && (
          <>
            {filterItem("eq")}
            {filterItem("ne")}
            {ranged && RANGE.map(filterItem)}
            <div className="my-1 border-t" />
            <MenuItem icon={<ArrowUp />} onSelect={run(() => onSort(field, 1))}>
              Sort ascending
            </MenuItem>
            <MenuItem icon={<ArrowDown />} onSelect={run(() => onSort(field, -1))}>
              Sort descending
            </MenuItem>
            <div className="my-1 border-t" />
          </>
        )}
        <MenuItem icon={<BarChartHorizontal />} onSelect={run(() => onDistribution(field))}>
          Value distribution of <span className="truncate font-mono">{field}</span>
        </MenuItem>
        <MenuItem icon={<Maximize2 />} onSelect={run(onView)}>
          View whole value
        </MenuItem>
        <MenuItem icon={<Copy />} onSelect={run(handleCopy)}>
          {scalar ? "Copy value" : "Copy as Extended JSON"}
        </MenuItem>
        {scalar && classified.type === "Date" && (
          <MenuItem icon={<Clock />} onSelect={run(() => setDateZone(zone === "utc" ? "local" : "utc"))}>
            {zone === "utc" ? "Show dates in local time" : "Show dates in UTC"}
          </MenuItem>
        )}
        {onRename && (
          <MenuItem icon={<TextCursorInput />} onSelect={run(onRename)}>
            Rename field…
          </MenuItem>
        )}
        {/* Removing can be undone, so it doesn't ask first. */}
        {onRemove && (
          <MenuItem icon={<Trash2 />} tone="danger" onSelect={run(onRemove)}>
            {removeLabel}
          </MenuItem>
        )}
      </PopoverContent>
    </Popover>
  );
}
