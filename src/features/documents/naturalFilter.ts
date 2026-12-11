import type { EJson } from "../../services/mongoApiService";
import { kindOfField, parseValue, type FieldInfo, type Operator, type Sort } from "./filter";
import { readDateWords } from "./relativeDates";
import type { StoredCondition, StoredItem } from "./savedFilters";

// Reads a filter written as an English sentence, such as
// "status is active and total over 100, created in the last 7 days, sorted by total descending",
// into conditions. It knows the collection's field names and a fixed set of phrases; whatever it
// can't read is handed back rather than guessed. Words and field names are matched without regard
// to case; values keep the case they were typed in.

export interface ReadFilter {
  // Combined with "and"; a group combines its conditions with "or".
  items: StoredItem[];
  sort: Sort | null;
  // Parts of the sentence that could not be read.
  notUnderstood: string[];
}

const norm = (text: string) => text.toLowerCase().replace(/[\s._-]+/g, "");

// The field a run of words names: its whole path ("customer email", "createdAt"), or the last part
// of its path when only one field ends that way ("email").
function findField(words: string, fields: FieldInfo[]): string | null {
  const wanted = norm(words);
  if (!wanted) return null;

  const exact = fields.find((field) => norm(field.path) === wanted);
  if (exact) return exact.path;

  const name = (field: FieldInfo) => norm(field.path.split(".").pop() ?? "");
  const byName = fields.filter((field) => name(field) === wanted);
  if (byName.length === 1) return byName[0].path;
  if (byName.length > 1) return null;

  // What people call a field without its usual ending: "created" for createdAt or created_at,
  // "customer" for customerId; again only when one field fits.
  const byStem = fields.filter((field) => STEM_ENDINGS.some((ending) => name(field) === wanted + ending));
  return byStem.length === 1 ? byStem[0].path : null;
}

const STEM_ENDINGS = ["at", "on", "date", "time", "id"];

// The field the clause starts with, the longest name that fits, and the words after it.
function splitField(clause: string, fields: FieldInfo[]): { field: string; rest: string } | null {
  const words = clause.split(" ");

  for (let count = Math.min(words.length, 6); count > 0; count--) {
    const field = findField(words.slice(0, count).join(" "), fields);
    if (field) return { field, rest: words.slice(count).join(" ") };
  }

  return null;
}

const PRESENT = /^(exists|is set|is present|present|is not missing)$/i;
const ABSENT = /^(is missing|missing|does not exist|doesn't exist|is not set|is unset|not set|is absent)$/i;

// Longest phrases first, so that "is not" wins over "is".
const OPERATORS: [RegExp, Operator][] = [
  [/^(is not equal to|not equal to|is not|isn't|not|!=|<>|≠)(\s+|$)/i, "ne"],
  [/^(is at least|at least|no less than|>=|≥)(\s+|$)/i, "gte"],
  [/^(is at most|at most|no more than|<=|≤)(\s+|$)/i, "lte"],
  [/^(is over|is above|is more than|is greater than|over|above|more than|greater than|>)(\s+|$)/i, "gt"],
  [/^(is under|is below|is less than|under|below|less than|fewer than|<)(\s+|$)/i, "lt"],
  [/^(starts with|begins with)(\s+|$)/i, "startsWith"],
  [/^(ends with)(\s+|$)/i, "endsWith"],
  [/^(contains|includes|has|like)(\s+|$)/i, "contains"],
  [/^(is equal to|equal to|equals|is|==|=|:)(\s+|$)/i, "eq"],
];

const DATE_OPERATORS: [RegExp, Operator][] = [
  [/^(since|from|on or after)\s+/i, "gte"],
  [/^(after)\s+/i, "gt"],
  [/^(before|until)\s+/i, "lt"],
];

const unquote = (text: string) => text.trim().replace(/^(["'])(.*)\1$/, "$2");

type Clause = { conditions: StoredCondition[] } | { error: string };

// The value of a condition, read as the type the field holds.
function valueFor(field: string, operator: Operator, text: string, fields: FieldInfo[]): EJson | undefined {
  const raw = unquote(text);
  if (raw === "") return undefined;
  if (operator === "contains" || operator === "startsWith" || operator === "endsWith") return raw;

  const kind = kindOfField(fields, field);
  const typed = kind === "boolean" ? raw.replace(/^yes$/i, "true").replace(/^no$/i, "false") : raw;
  const parsed = parseValue(typed, kind === "raw" ? "auto" : kind);

  return parsed.ok ? parsed.value : undefined;
}

// One clause with its field, e.g. "total over 100". `previous` lends its field to a clause that starts
// with an operator ("total over 10 and under 100"), and its operator as well to a bare value given as
// an alternative ("status is new or paid", where `alternative` is set).
function readClause(clause: string, fields: FieldInfo[], previous: StoredCondition | null, alternative: boolean): Clause {
  // "with coupon", "without coupon", "has no coupon"
  const presence = /^(with|has no|without|no)\s+(.+)$/i.exec(clause);
  if (presence) {
    const field = findField(presence[2], fields);
    const operator = presence[1].toLowerCase() === "with" ? "exists" : "notExists";
    if (field) return { conditions: [{ field, operator, value: null }] };
  }

  const split = splitField(clause, fields);
  const startsWithOperator = OPERATORS.some(([pattern]) => pattern.test(clause)) || /^between\s/i.test(clause);
  // Only a clause that clearly continues the previous one borrows its field; anything else naming
  // an unknown field is not understood rather than read as a value.
  const borrows = !split && previous !== null && (startsWithOperator || alternative);
  const field = split?.field ?? (borrows ? previous?.field : undefined);
  const rest = split ? split.rest : clause;

  if (!field) return { error: clause };

  if (PRESENT.test(rest)) return { conditions: [{ field, operator: "exists", value: null }] };
  if (ABSENT.test(rest)) return { conditions: [{ field, operator: "notExists", value: null }] };

  if (kindOfField(fields, field) === "date") {
    const read = readDateWords(rest.replace(/^(was |is |were |are )?(in the |during the |within the |in |during |within )?/i, ""));
    if (read) return { conditions: [{ field, operator: read.operator, value: read.value }] };

    for (const [pattern, operator] of DATE_OPERATORS) {
      const match = pattern.exec(rest);
      const value = match ? valueFor(field, operator, rest.slice(match[0].length), fields) : undefined;
      if (value !== undefined) return { conditions: [{ field, operator, value }] };
    }
  }

  const between = /^(?:is )?between\s+(.+?)\s+and\s+(.+)$/i.exec(rest);
  if (between) {
    const low = valueFor(field, "gte", between[1], fields);
    const high = valueFor(field, "lte", between[2], fields);
    if (low === undefined || high === undefined) return { error: clause };

    return {
      conditions: [
        { field, operator: "gte", value: low },
        { field, operator: "lte", value: high },
      ],
    };
  }

  const found = OPERATORS.find(([pattern]) => pattern.test(rest));
  // Without an operator, a value right after the field is equality ("status active"); with neither field
  // nor operator, the clause is a value for the previous condition ("status is new or paid").
  const operator = found?.[1] ?? (split ? "eq" : (previous?.operator ?? "eq"));
  const valueText = found ? rest.replace(found[0], "") : rest;
  const value = valueFor(field, operator, valueText, fields);

  return value === undefined ? { error: clause } : { conditions: [{ field, operator, value }] };
}

const DIRECTION_WORDS: [RegExp, 1 | -1][] = [
  [/\s+(desc|descending|newest first|latest first|largest first|highest first|z to a)$/i, -1],
  [/\s+(asc|ascending|oldest first|smallest first|lowest first|a to z)$/i, 1],
];

// "sorted by total descending", "order by name", "newest first" (on the first date field).
function readSort(text: string, fields: FieldInfo[]): { sort: Sort | null; rest: string; error?: string } {
  const sortAt = /(^|,\s*|\s+)(sorted by|sort by|ordered by|order by)\s+([^,]+)$/i.exec(text);

  if (sortAt) {
    let phrase = sortAt[3].trim();
    let direction: 1 | -1 = 1;

    for (const [pattern, value] of DIRECTION_WORDS) {
      if (pattern.test(phrase)) {
        phrase = phrase.replace(pattern, "");
        direction = value;
      }
    }

    const field = findField(phrase, fields);
    const rest = text.slice(0, sortAt.index).trim();

    return field ? { sort: { field, direction }, rest } : { sort: null, rest, error: sortAt[0].replace(/^[,\s]+/, "") };
  }

  const newest = /(^|,\s*|\s+)(newest|latest|oldest) first$/i.exec(text);
  if (newest) {
    const date = fields.find((field) => kindOfField(fields, field.path) === "date");
    const rest = text.slice(0, newest.index).trim();
    const direction = newest[2].toLowerCase() === "oldest" ? 1 : -1;

    return date ? { sort: { field: date.path, direction }, rest } : { sort: null, rest, error: newest[0].replace(/^[,\s]+/, "") };
  }

  return { sort: null, rest: text };
}

// Splits on "and" and commas, keeping "between 10 and 20" together.
function clauses(text: string): string[] {
  const parts = text
    .split(/\s*[,;]\s*|\s+and\s+/i)
    .map((part) => part.trim())
    .filter(Boolean);
  const merged: string[] = [];

  for (const part of parts) {
    const last = merged[merged.length - 1];
    if (last && /\bbetween\s+\S+$/i.test(last)) merged[merged.length - 1] = `${last} and ${part}`;
    else merged.push(part);
  }

  return merged;
}

export function readFilter(text: string, fields: FieldInfo[]): ReadFilter {
  const cleaned = text
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/\s+/g, " ")
    .replace(/^(show me |show |find |list |get |documents |docs )+/i, "")
    .replace(/^(where|whose|that|which) /i, "");

  const { sort, rest, error } = readSort(cleaned, fields);
  const items: StoredItem[] = [];
  const notUnderstood: string[] = error ? [error] : [];
  let previous: StoredCondition | null = null;

  for (const part of clauses(rest)) {
    const alternatives = part.split(/\s+or\s+/i);
    const read: StoredCondition[] = [];

    for (const [position, alternative] of alternatives.entries()) {
      const clause = readClause(alternative, fields, previous, position > 0);

      if ("error" in clause) {
        notUnderstood.push(alternative);
      } else {
        read.push(...clause.conditions);
        previous = clause.conditions[clause.conditions.length - 1];
      }
    }

    if (alternatives.length > 1 && read.length > 1) items.push({ group: read });
    else items.push(...read);
  }

  return { items, sort, notUnderstood };
}
