import { classify, summarize } from "../../lib/ejson";
import type { EJson } from "../../services/mongoApiService";
import {
  ANY_FIELD,
  isGroup,
  kindOfValue,
  needsValue,
  normalizeItems,
  OPERATOR_LABEL,
  type Condition,
  type FilterItem,
  type MatchMode,
  type Operator,
  type Sort,
} from "./filter";
import { describeDate, isDateOperator, isValidDateValue } from "./relativeDates";

// A condition as stored: ids only matter while it is on screen.
export type StoredCondition = Omit<Condition, "id"> & {
  // Set on a saved filter's condition whose value is asked for each time the filter is applied:
  // what to call it when asking. The stored value is then the one offered first.
  ask?: string;
};

// A group as stored: conditions combined the opposite way to the filter's match mode.
export interface StoredGroup {
  group: StoredCondition[];
}

export type StoredItem = StoredCondition | StoredGroup;

const isStoredGroup = (item: StoredItem): item is StoredGroup => "group" in item;

export interface FilterState {
  // Conditions and groups; the name predates groups and is kept so stored filters stay readable.
  conditions: StoredItem[];
  match: MatchMode;
  sort: Sort | null;
}

export interface SavedFilter {
  id: string;
  name: string;
  state: FilterState;
}

export interface CollectionFilters {
  saved: SavedFilter[];
  // Most recent first.
  recent: FilterState[];
}

export const EMPTY_FILTERS: CollectionFilters = { saved: [], recent: [] };

const MAX_RECENT = 10;
const MAX_SUMMARY_VALUE = 24;

const withoutId = ({ field, operator, value }: Condition): StoredCondition => ({ field, operator, value });
const withId = (condition: StoredCondition): Condition => ({ ...condition, id: crypto.randomUUID() });

export function toState(items: FilterItem[], match: MatchMode, sort: Sort | null): FilterState {
  return {
    conditions: normalizeItems(items).map((item) =>
      isGroup(item) ? { group: item.group.map(withoutId) } : withoutId(item),
    ),
    match,
    sort,
  };
}

export function toConditions(state: FilterState): FilterItem[] {
  return state.conditions.map((item) =>
    isStoredGroup(item) ? { id: crypto.randomUUID(), group: item.group.map(withId) } : withId(item),
  );
}

const flatten = (state: FilterState): StoredCondition[] =>
  state.conditions.flatMap((item) => (isStoredGroup(item) ? item.group : [item]));

const sameState = (a: FilterState, b: FilterState) => JSON.stringify(a) === JSON.stringify(b);

// True when `larger` contains every condition of `smaller` and at least one more, grouped or not.
function extendsState(larger: FilterState, smaller: FilterState): boolean {
  const largerConditions = flatten(larger);
  const smallerConditions = flatten(smaller);
  const keys = new Set(largerConditions.map((condition) => JSON.stringify(condition)));

  return (
    largerConditions.length > smallerConditions.length &&
    smallerConditions.every((condition) => keys.has(JSON.stringify(condition)))
  );
}

// Returns the same array when nothing changes, so callers can skip saving.
export function recordRecent(recent: FilterState[], state: FilterState): FilterState[] {
  if (state.conditions.length === 0 || (recent.length > 0 && sameState(recent[0], state))) {
    return recent;
  }

  // While a filter is being built chip by chip, or only its sort changes, keep only its latest form.
  const refinesLatest =
    recent.length > 0 && (extendsState(state, recent[0]) || sameState({ ...state, sort: null }, { ...recent[0], sort: null }));
  const rest = refinesLatest ? recent.slice(1) : recent;

  return [state, ...rest.filter((other) => !sameState(other, state))].slice(0, MAX_RECENT);
}

// Adds a saved filter, replacing one with the same name.
export function saveFilter(saved: SavedFilter[], name: string, state: FilterState): SavedFilter[] {
  const existing = saved.find((filter) => filter.name.toLowerCase() === name.toLowerCase());

  return existing
    ? saved.map((filter) => (filter === existing ? { ...filter, name, state } : filter))
    : [...saved, { id: crypto.randomUUID(), name, state }];
}

function valueText(value: EJson): string {
  const classified = classify(value);
  const text = summarize(classified);
  const shown = text.length > MAX_SUMMARY_VALUE ? `${text.slice(0, MAX_SUMMARY_VALUE)}…` : text;

  return classified.kind === "scalar" && classified.type === "String" ? `"${shown}"` : shown;
}

const describeCondition = ({ field, operator, value, ask }: StoredCondition) => {
  const name = field === ANY_FIELD ? "any field" : field;
  if (ask !== undefined) return `${name} ${OPERATOR_LABEL[operator]} ‹${ask}›`;
  if (isDateOperator(operator)) return `${name} ${describeDate(operator, value)}`;
  return needsValue(operator) ? `${name} ${OPERATOR_LABEL[operator]} ${valueText(value)}` : `${name} ${OPERATOR_LABEL[operator]}`;
};

// One-line description, e.g. `status is "active" and (total > 100 or coupon exists), sorted by createdAt ↓`.
export function describeState(state: FilterState): string {
  const [outer, inner] = state.match === "all" ? [" and ", " or "] : [" or ", " and "];

  const conditions = state.conditions
    .map((item) => {
      if (!isStoredGroup(item)) return describeCondition(item);

      const group = item.group.map(describeCondition).join(inner);
      // Brackets only matter when the group sits next to something else.
      return state.conditions.length > 1 ? `(${group})` : group;
    })
    .join(outer);

  const sort = state.sort ? `sorted by ${state.sort.field} ${state.sort.direction === 1 ? "↑" : "↓"}` : "";

  return [conditions, sort].filter(Boolean).join(", ");
}

// A saved filter together with the collection it belongs to.
export interface SavedFilterLocation {
  connectionId: string;
  database: string;
  collection: string;
  filter: SavedFilter;
}

// Flattens the whole store (connection id -> "database.collection" -> filters) into its saved filters.
export function parseAllSavedFilters(value: unknown): SavedFilterLocation[] {
  if (!isRecord(value)) return [];

  const locations: SavedFilterLocation[] = [];

  for (const [connectionId, collections] of Object.entries(value)) {
    if (!isRecord(collections)) continue;

    for (const [namespace, filters] of Object.entries(collections)) {
      // Database names can't contain a dot, so the first one separates the two parts.
      const dot = namespace.indexOf(".");
      if (dot <= 0 || dot === namespace.length - 1) continue;

      for (const filter of parseCollectionFilters(filters).saved) {
        locations.push({
          connectionId,
          database: namespace.slice(0, dot),
          collection: namespace.slice(dot + 1),
          filter,
        });
      }
    }
  }

  return locations;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCondition(value: unknown): StoredCondition | null {
  if (
    !isRecord(value) ||
    typeof value.field !== "string" ||
    typeof value.operator !== "string" ||
    !(value.operator in OPERATOR_LABEL)
  ) {
    return null;
  }

  if (isDateOperator(value.operator) && !isValidDateValue(value.operator, value.value)) return null;

  const condition: StoredCondition = {
    field: value.field,
    operator: value.operator as Operator,
    value: (value.value ?? null) as EJson,
  };
  // A question that can't be asked is dropped, keeping the condition with its stored value.
  if (typeof value.ask === "string" && value.ask.trim() && canAsk(condition)) condition.ask = value.ask.trim();

  return condition;
}

// Whether a condition's value can be asked for when a filter is applied: one typed value,
// not dates in words or values that have no text form.
export const canAsk = ({ operator, value }: StoredCondition) =>
  needsValue(operator) && !isDateOperator(operator) && !["raw", "null"].includes(kindOfValue(value));

export function parseState(value: unknown): FilterState | null {
  if (!isRecord(value) || !Array.isArray(value.conditions)) return null;

  const conditions: StoredItem[] = [];

  for (const item of value.conditions) {
    if (isRecord(item) && Array.isArray(item.group)) {
      const group = item.group.map(parseCondition);

      if (group.some((condition) => condition === null)) return null;
      // Same rule as on screen: a group of one is that condition, an empty one is nothing.
      if (group.length > 1) conditions.push({ group: group as StoredCondition[] });
      else conditions.push(...(group as StoredCondition[]));
    } else {
      const condition = parseCondition(item);

      if (!condition) return null;
      conditions.push(condition);
    }
  }

  const sort =
    isRecord(value.sort) && typeof value.sort.field === "string" && (value.sort.direction === 1 || value.sort.direction === -1)
      ? { field: value.sort.field, direction: value.sort.direction as 1 | -1 }
      : null;

  return { conditions, match: value.match === "any" ? "any" : "all", sort };
}

// Reads what was stored, dropping anything that doesn't have the expected shape.
export function parseCollectionFilters(value: unknown): CollectionFilters {
  if (!isRecord(value)) return EMPTY_FILTERS;

  const saved: SavedFilter[] = [];

  for (const filter of Array.isArray(value.saved) ? value.saved : []) {
    const state = isRecord(filter) ? parseState(filter.state) : null;

    if (state && isRecord(filter) && typeof filter.id === "string" && typeof filter.name === "string") {
      saved.push({ id: filter.id, name: filter.name, state });
    }
  }

  const recent = (Array.isArray(value.recent) ? value.recent : [])
    .map(parseState)
    .filter((state): state is FilterState => state !== null)
    .slice(0, MAX_RECENT);

  return { saved, recent };
}
