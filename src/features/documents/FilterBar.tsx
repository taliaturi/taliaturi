import { ArrowDown, ArrowUp, Braces, MessageSquareText, Plus, Search, X } from "lucide-react";
import { Fragment, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/field";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover";
import { cn } from "../../lib/cn";
import { displayDate, useDateZone } from "../../lib/dates";
import { classify, summarize, TONE_CLASS } from "../../lib/ejson";
import type { EJson, FieldValues } from "../../services/mongoApiService";
import { ConditionEditor } from "./ConditionEditor";
import { DescribeFilter } from "./DescribeFilter";
import { toConditions } from "./savedFilters";
import {
  ANY_FIELD,
  isGroup,
  isSearch,
  needsValue,
  normalizeItems,
  OPERATOR_LABEL,
  type Condition,
  type ConditionGroup,
  type FieldInfo,
  type FilterItem,
  type MatchMode,
  type Sort,
} from "./filter";
import { describeDate, isDateOperator } from "./relativeDates";

const MAX_CHIP_TEXT = 40;
const chipClass = "inline-flex h-7 max-w-full items-center rounded-md border bg-app font-mono text-xs";
const removeClass =
  "flex h-full shrink-0 items-center rounded-r-md px-1 text-subtle hover:bg-hover hover:text-fg [&_svg]:size-3.5";
const wordClass = "px-0.5 text-xs text-subtle select-none";

export function ChipValue({ value }: { value: EJson }) {
  const zone = useDateZone();
  const classified = classify(value);
  // Dates as the documents show them, not as Extended JSON.
  const date = classified.kind === "scalar" && classified.type === "Date" ? displayDate(classified.text, zone) : null;
  const text = date?.text ?? summarize(classified);
  const shown = text.length > MAX_CHIP_TEXT ? `${text.slice(0, MAX_CHIP_TEXT)}…` : text;

  if (classified.kind !== "scalar") {
    return <span className="truncate text-subtle">{shown}</span>;
  }

  return (
    <span className={cn("truncate", TONE_CLASS[classified.tone])} title={date?.hint}>
      {classified.type === "String" ? `"${shown}"` : shown}
    </span>
  );
}

const searchCondition = (text: string, id: string = crypto.randomUUID()): Condition => ({
  id,
  field: ANY_FIELD,
  operator: "contains",
  value: text.trim(),
});

// Edits the text of a search chip.
function SearchEditor({ initial, onSubmit }: { initial: string; onSubmit: (text: string) => void }) {
  const [text, setText] = useState(initial);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (text.trim() !== "") onSubmit(text);
  };

  return (
    <form onSubmit={handleSubmit} className="flex w-72 items-center gap-2 p-3">
      <Input
        autoFocus
        aria-label="Search every field for"
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="min-w-0 flex-1 font-mono text-xs"
      />
      <Button type="submit" variant="primary" disabled={text.trim() === ""}>
        Search
      </Button>
    </form>
  );
}

interface FilterBarProps {
  fields: FieldInfo[];
  // Conditions and groups of conditions. A group combines its conditions the opposite way to the bar:
  // with "or" when the bar matches all, with "and" when it matches any.
  conditions: FilterItem[];
  match: MatchMode;
  sort: Sort | null;
  onConditionsChange: (conditions: FilterItem[]) => void;
  onMatchChange: (match: MatchMode) => void;
  onSortChange: (sort: Sort | null) => void;
  // Removes every condition and the sort in one step.
  onClear: () => void;
  onEditJson: () => void;
  // Extra controls shown with the bar's own actions.
  actions?: ReactNode;
  // Lists the values of a field in the documents matched by the filter without the condition `excluding`.
  suggestValues?: (field: string, excluding?: string) => Promise<FieldValues>;
  // Replaces conditions, match and sort in one step.
  onApply: (conditions: FilterItem[], match: MatchMode, sort: Sort | null) => void;
}

export function FilterBar({
  fields,
  conditions,
  match,
  sort,
  onConditionsChange,
  onMatchChange,
  onSortChange,
  onClear,
  onEditJson,
  actions,
  suggestValues,
  onApply,
}: FilterBarProps) {
  // Which editor is open: a condition id, "new", or a prefixed id while adding to a condition or group.
  const [editing, setEditing] = useState<string | null>(null);
  const toggle = (key: string) => (open: boolean) => setEditing(open ? key : null);
  const [search, setSearch] = useState("");

  const topWord = match === "all" ? "and" : "or";
  const groupWord = match === "all" ? "or" : "and";
  const hasGroups = conditions.some(isGroup);

  const change = (next: FilterItem[]) => {
    setEditing(null);
    onConditionsChange(normalizeItems(next));
  };

  // Replaces a top-level item, or removes it when `next` is null.
  const replaceItem = (id: string, next: FilterItem | null) =>
    change(conditions.flatMap((item) => (item.id === id ? (next ? [next] : []) : [item])));

  const editor = (key: string, trigger: ReactNode, onSubmit: (condition: Condition) => void, initial?: Condition) => (
    <Popover open={editing === key} onOpenChange={toggle(key)}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent>
        {initial && isSearch(initial) ? (
          <SearchEditor initial={String(initial.value)} onSubmit={(text) => onSubmit(searchCondition(text, initial.id))} />
        ) : (
          <ConditionEditor
            fields={fields}
            initial={initial}
            onSubmit={(next) => onSubmit({ ...next, id: initial?.id ?? crypto.randomUUID() })}
            suggestValues={suggestValues && ((field) => suggestValues(field, initial?.id))}
          />
        )}
      </PopoverContent>
    </Popover>
  );

  // `combine` adds the button that turns a single condition into a group.
  const chip = (
    condition: Condition,
    onChange: (next: Condition) => void,
    onRemove: () => void,
    combine?: (added: Condition) => void,
  ) => (
    <span className={chipClass}>
      {editor(
        condition.id,
        <button
          type="button"
          title="Edit filter"
          className="flex h-full min-w-0 items-center gap-1.5 overflow-hidden rounded-l-md pr-1 pl-2 hover:bg-hover"
        >
          {isSearch(condition) ? (
            <span className="shrink-0 font-sans text-muted">any field</span>
          ) : (
            <span className="truncate text-fg">{condition.field}</span>
          )}
          {isDateOperator(condition.operator) ? (
            <span className="truncate font-sans text-muted">{describeDate(condition.operator, condition.value)}</span>
          ) : (
            <>
              <span className="shrink-0 font-sans text-muted">{OPERATOR_LABEL[condition.operator]}</span>
              {needsValue(condition.operator) && <ChipValue value={condition.value} />}
            </>
          )}
        </button>,
        onChange,
        condition,
      )}
      {combine &&
        editor(
          `with:${condition.id}`,
          <button
            type="button"
            title={`Combine with another condition using "${groupWord}"`}
            aria-label={`Add a condition combined with ${condition.field} using ${groupWord}`}
            className="flex h-full shrink-0 items-center border-l px-1.5 font-sans text-xs text-subtle hover:bg-hover hover:text-fg"
          >
            {groupWord}
          </button>,
          combine,
        )}
      <button type="button" aria-label={`Remove filter on ${condition.field}`} className={removeClass} onClick={onRemove}>
        <X />
      </button>
    </span>
  );

  const group = (item: ConditionGroup) => {
    const setGroup = (next: Condition[]) => replaceItem(item.id, { ...item, group: next });

    return (
      <span
        role="group"
        aria-label={`Conditions combined with ${groupWord}`}
        className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-lg border border-dashed p-0.5"
      >
        {item.group.map((condition, index) => (
          <Fragment key={condition.id}>
            {index > 0 && <span className={wordClass}>{groupWord}</span>}
            {chip(
              condition,
              (next) => setGroup(item.group.map((other) => (other.id === condition.id ? next : other))),
              () => setGroup(item.group.filter((other) => other.id !== condition.id)),
            )}
          </Fragment>
        ))}
        {editor(
          `in:${item.id}`,
          <button
            type="button"
            title={`Add another condition to this group ("${groupWord}")`}
            aria-label={`Add a condition to the ${groupWord} group`}
            className="inline-flex h-7 items-center gap-0.5 rounded-md px-1.5 text-xs text-subtle hover:bg-hover hover:text-fg"
          >
            <Plus className="size-3" />
            {groupWord}
          </button>,
          (added) => setGroup([...item.group, added]),
        )}
      </span>
    );
  };

  const handleSearch = (event: FormEvent) => {
    event.preventDefault();
    if (search.trim() === "") return;

    change([...conditions, searchCondition(search)]);
    setSearch("");
  };

  return (
    // In a narrow window the conditions go to a row of their own, under the buttons, rather than be squeezed between them.
    <div className="@container flex min-w-0 shrink-0 grow basis-[560px] flex-wrap items-start gap-2 p-2">
      <form role="search" onSubmit={handleSearch} className="relative shrink-0">
        <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-subtle" />
        <Input
          aria-label="Search every field"
          data-search-all
          placeholder="Search all fields (Ctrl+F)"
          title="Finds the text in any field, and a number or ObjectId in fields of that type. Enter to add it to the filter."
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setSearch("");
          }}
          className="h-7 w-48 pl-7 text-xs"
        />
      </form>
      <Popover open={editing === "describe"} onOpenChange={toggle("describe")}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            className="h-7 shrink-0 px-2 text-xs"
            title="Write the filter as a sentence, e.g. status is active and total over 100"
          >
            <MessageSquareText className="size-3.5" />
            Type a filter
          </Button>
        </PopoverTrigger>
        <PopoverContent>
          <DescribeFilter
            fields={fields}
            // Groups mean "or" only in a filter that matches all of its conditions.
            blocked={
              match === "any" && conditions.length > 0
                ? "The filter matches any of its conditions; switch it to match all to add to it."
                : null
            }
            onAdd={(read) => {
              setEditing(null);
              const added = toConditions({ conditions: read.items, match: "all", sort: null });
              onApply(normalizeItems([...conditions, ...added]), "all", read.sort ?? sort);
            }}
          />
        </PopoverContent>
      </Popover>
      <div className="flex min-w-72 flex-1 flex-wrap items-center gap-1.5 @max-3xl:order-last @max-3xl:basis-full">
        {conditions.map((item, index) => (
          <Fragment key={item.id}>
            {/* Spelled out only once there are groups; flat filters rely on the Match button alone. */}
            {index > 0 && hasGroups && <span className={wordClass}>{topWord}</span>}
            {isGroup(item)
              ? group(item)
              : chip(
                  item,
                  (next) => replaceItem(item.id, next),
                  () => replaceItem(item.id, null),
                  (added) => replaceItem(item.id, { id: crypto.randomUUID(), group: [item, added] }),
                )}
          </Fragment>
        ))}

        {editor(
          "new",
          <button
            type="button"
            className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed px-2 text-xs text-muted hover:bg-hover hover:text-fg"
          >
            <Plus className="size-3.5" />
            {conditions.length === 0 ? "Add filter" : "Add"}
          </button>,
          (added) => change([...conditions, added]),
        )}

        {conditions.length > 1 && (
          <button
            type="button"
            title="Switch between matching all filters and matching any of them. Groups switch the other way."
            className="h-7 rounded-md px-2 text-xs text-muted hover:bg-hover hover:text-fg"
            onClick={() => onMatchChange(match === "all" ? "any" : "all")}
          >
            Match <span className="font-medium text-fg">{match === "all" ? "all" : "any"}</span>
          </button>
        )}

        {sort && (
          <span className={chipClass}>
            <button
              type="button"
              title="Reverse sort direction"
              className="flex h-full min-w-0 items-center gap-1.5 rounded-l-md pr-1 pl-2 hover:bg-hover"
              onClick={() => onSortChange({ field: sort.field, direction: sort.direction === 1 ? -1 : 1 })}
            >
              <span className="shrink-0 font-sans text-muted">Sort</span>
              <span className="truncate text-fg">{sort.field}</span>
              {sort.direction === 1 ? <ArrowUp className="size-3.5 shrink-0" /> : <ArrowDown className="size-3.5 shrink-0" />}
            </button>
            <button type="button" aria-label="Remove sort" className={removeClass} onClick={() => onSortChange(null)}>
              <X />
            </button>
          </span>
        )}
      </div>

      {(conditions.length > 0 || sort) && (
        <Button variant="ghost" className="h-7 shrink-0 px-2 text-xs" onClick={onClear}>
          Clear
        </Button>
      )}
      {actions}
      <Button variant="ghost" className="h-7 shrink-0 px-2 text-xs" title="Write the filter as JSON" onClick={onEditJson}>
        <Braces className="size-3.5" />
        JSON
      </Button>
    </div>
  );
}
