import type { EJson } from "../../services/mongoApiService";
import { canAsk, type FilterState, type StoredCondition, type StoredItem } from "./savedFilters";

// Where a condition sits in a filter: "2" for the third item, "2.0" for the first condition of that group.
export type ConditionKey = string;

export interface KeyedCondition {
  key: ConditionKey;
  condition: StoredCondition;
}

function conditionsOf(state: FilterState): KeyedCondition[] {
  return state.conditions.flatMap((item, index) =>
    "group" in item
      ? item.group.map((condition, inner) => ({ key: `${index}.${inner}`, condition }))
      : [{ key: String(index), condition: item }],
  );
}

function mapConditions(state: FilterState, change: (condition: StoredCondition, key: ConditionKey) => StoredCondition) {
  const conditions: StoredItem[] = state.conditions.map((item, index) =>
    "group" in item
      ? { group: item.group.map((condition, inner) => change(condition, `${index}.${inner}`)) }
      : change(item, String(index)),
  );

  return { ...state, conditions };
}

// The conditions whose value could be asked for when the filter is applied.
export const askableConditions = (state: FilterState) =>
  conditionsOf(state).filter(({ condition }) => canAsk(condition));

// The conditions whose value is asked for, in the order they appear.
export const asksOf = (state: FilterState) =>
  conditionsOf(state).filter(({ condition }) => condition.ask !== undefined);

export const hasAsks = (state: FilterState) => asksOf(state).length > 0;

// Marks the conditions in `labels` as asked for, under that name; every other condition keeps its value.
export function setAsks(state: FilterState, labels: Record<ConditionKey, string>): FilterState {
  return mapConditions(state, (condition, key) => {
    const { ask: _previous, ...plain } = condition;
    const label = labels[key]?.trim();

    return label && canAsk(plain) ? { ...plain, ask: label } : plain;
  });
}

// The filter with the given values in place of the questions, ready to be applied.
export function fillAsks(state: FilterState, values: Record<ConditionKey, EJson>): FilterState {
  return mapConditions(state, (condition, key) => {
    const { ask, ...plain } = condition;
    if (ask === undefined) return condition;

    return key in values ? { ...plain, value: values[key] } : plain;
  });
}

// A name to ask a value by, from its field: the last part of a dotted path.
export function defaultLabel(field: string): string {
  const last = field.split(".").pop() ?? field;
  return last === "*" ? "text" : last;
}
