import type { EJson, FieldQuality } from "../../services/mongoApiService";
import type { Condition } from "../documents/filter";
import { mixedTypes, onlyNumbers } from "../distribution/distribution";

export interface Findings {
  missing: number;
  null: number;
  empty: number;
  // The types of value the field holds, when they are of more than one kind that doesn't compare.
  mixed: string[];
}

const countOf = (field: FieldQuality, typeName: string) =>
  field.types.find((entry) => entry.typeName === typeName)?.count ?? 0;

export function findingsOf(field: FieldQuality): Findings {
  const mixed = mixedTypes(field.types);

  return {
    missing: countOf(field, "missing"),
    null: countOf(field, "null"),
    empty: field.empty,
    // Numbers of different types match each other in filters and sorts, so they are no problem.
    mixed: onlyNumbers(mixed) ? [] : mixed,
  };
}

export const hasFindings = (findings: Findings) =>
  findings.missing > 0 || findings.null > 0 || findings.empty > 0 || findings.mixed.length > 0;

// The fields worth checking: those not reached through an array, whose types a path can't tell apart, and not _id.
export function fieldsToCheck(paths: string[], limit: number): { fields: string[]; left: number } {
  const fields = paths.filter((path) => path !== "_id" && !path.startsWith("_id."));
  return { fields: fields.slice(0, limit), left: Math.max(fields.length - limit, 0) };
}

// The conditions that show the documents sharing a set of values. Null also matches a missing field,
// which is how a unique index sees it too.
export const conditionsFor = (values: { [field: string]: EJson }): Omit<Condition, "id">[] =>
  Object.entries(values).map(([field, value]) => ({ field, operator: "eq", value }));

// Index keys whose repeats can be checked: plain ascending or descending ones.
export const checkableKinds = (kinds: string[]) =>
  kinds.length > 0 && kinds.every((kind) => kind === "asc" || kind === "desc");
