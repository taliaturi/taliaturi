import type { EJson } from "../../services/mongoApiService";

// Conditions on dates that are kept in words and turned into dates each time the filter runs,
// so that "in the last 7 days" saved today still means the last 7 days next month.

export type DateOperator = "within" | "olderThan" | "during" | "onDay";

export const DATE_OPERATORS: DateOperator[] = ["within", "olderThan", "during", "onDay"];

export const isDateOperator = (operator: string): operator is DateOperator =>
  (DATE_OPERATORS as string[]).includes(operator);

export const UNITS = ["minute", "hour", "day", "week", "month", "year"] as const;
export type Unit = (typeof UNITS)[number];

export const PERIODS = [
  "today",
  "yesterday",
  "thisWeek",
  "lastWeek",
  "thisMonth",
  "lastMonth",
  "thisYear",
  "lastYear",
] as const;
export type Period = (typeof PERIODS)[number];

export const PERIOD_LABEL: Record<Period, string> = {
  today: "today",
  yesterday: "yesterday",
  thisWeek: "this week",
  lastWeek: "last week",
  thisMonth: "this month",
  lastMonth: "last month",
  thisYear: "this year",
  lastYear: "last year",
};

// The value each operator keeps: an amount of time back from now, a calendar period, or a day.
export interface Span {
  amount: number;
  unit: Unit;
}

export interface Within {
  period: Period;
}

export interface OnDay {
  day: string;
}

const DAY_TEXT = /^(\d{4})-(\d{2})-(\d{2})$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isSpan(value: unknown): value is Span {
  return (
    isRecord(value) &&
    typeof value.amount === "number" &&
    Number.isInteger(value.amount) &&
    value.amount > 0 &&
    (UNITS as readonly unknown[]).includes(value.unit)
  );
}

function dayStart(day: string): Date | null {
  const parts = DAY_TEXT.exec(day);
  if (!parts) return null;

  const [year, month, date] = [Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])];
  const start = new Date(year, month, date);

  // Rejects days such as 2026-02-31, which Date would roll over into March.
  return start.getFullYear() === year && start.getMonth() === month && start.getDate() === date ? start : null;
}

export function isValidDateValue(operator: DateOperator, value: unknown): boolean {
  switch (operator) {
    case "within":
    case "olderThan":
      return isSpan(value);
    case "during":
      return isRecord(value) && (PERIODS as readonly unknown[]).includes(value.period);
    case "onDay":
      return isRecord(value) && typeof value.day === "string" && dayStart(value.day) !== null;
  }
}

export function defaultDateValue(operator: DateOperator, now = new Date()): EJson {
  switch (operator) {
    case "within":
      return { amount: 7, unit: "day" };
    case "olderThan":
      return { amount: 30, unit: "day" };
    case "during":
      return { period: "today" };
    case "onDay":
      return { day: dayText(now) };
  }
}

const pad = (value: number) => String(value).padStart(2, "0");

export const dayText = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

// `now` moved back by an amount of time. Days and longer follow the calendar, so they ignore
// daylight saving changes; a month back from 31 March is the last day of February.
function back(now: Date, { amount, unit }: Span): Date {
  const date = new Date(now);

  switch (unit) {
    case "minute":
      return new Date(now.getTime() - amount * 60_000);
    case "hour":
      return new Date(now.getTime() - amount * 3_600_000);
    case "day":
      date.setDate(date.getDate() - amount);
      return date;
    case "week":
      date.setDate(date.getDate() - 7 * amount);
      return date;
    case "month":
    case "year": {
      const months = unit === "month" ? amount : 12 * amount;
      const target = new Date(date.getFullYear(), date.getMonth() - months, 1);
      const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();

      target.setDate(Math.min(date.getDate(), lastDay));
      target.setHours(date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds());
      return target;
    }
  }
}

// Weeks start on Monday.
function periodRange(period: Period, now: Date): [Date, Date] {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = (from: Date, count: number) => new Date(from.getFullYear(), from.getMonth(), from.getDate() + count);
  const monday = days(today, -((today.getDay() + 6) % 7));
  const month = (offset: number) => new Date(now.getFullYear(), now.getMonth() + offset, 1);
  const year = (offset: number) => new Date(now.getFullYear() + offset, 0, 1);

  switch (period) {
    case "today":
      return [today, days(today, 1)];
    case "yesterday":
      return [days(today, -1), today];
    case "thisWeek":
      return [monday, days(monday, 7)];
    case "lastWeek":
      return [days(monday, -7), monday];
    case "thisMonth":
      return [month(0), month(1)];
    case "lastMonth":
      return [month(-1), month(0)];
    case "thisYear":
      return [year(0), year(1)];
    case "lastYear":
      return [year(-1), year(0)];
  }
}

export interface DateRange {
  from?: Date;
  // Exclusive.
  until?: Date;
}

export function dateRange(operator: DateOperator, value: EJson, now = new Date()): DateRange | null {
  if (!isValidDateValue(operator, value)) return null;

  switch (operator) {
    case "within":
      return { from: back(now, value as unknown as Span) };
    case "olderThan":
      return { until: back(now, value as unknown as Span) };
    case "during": {
      const [from, until] = periodRange((value as unknown as Within).period, now);
      return { from, until };
    }
    case "onDay": {
      const from = dayStart((value as unknown as OnDay).day) as Date;
      return { from, until: new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1) };
    }
  }
}

const toDate = (date: Date): EJson => ({ $date: { $numberLong: String(date.getTime()) } });

// The query clause for a field. A value that can't be read matches nothing rather than everything.
export function dateClause(field: string, operator: DateOperator, value: EJson, now = new Date()): { [key: string]: EJson } {
  const range = dateRange(operator, value, now);
  if (!range) return { $expr: false };

  const bounds: { [key: string]: EJson } = {};
  if (range.from) bounds.$gte = toDate(range.from);
  if (range.until) bounds.$lt = toDate(range.until);

  return { [field]: bounds };
}

const plural = (amount: number, unit: Unit) => (amount === 1 ? unit : `${amount} ${unit}s`);

// The condition in words, after the field's name: "in the last 7 days", "this month".
export function describeDate(operator: DateOperator, value: EJson): string {
  if (!isValidDateValue(operator, value)) return "(unreadable date)";

  switch (operator) {
    case "within":
      return `in the last ${plural((value as unknown as Span).amount, (value as unknown as Span).unit)}`;
    case "olderThan": {
      const { amount, unit } = value as unknown as Span;
      return `more than ${amount} ${amount === 1 ? unit : `${unit}s`} ago`;
    }
    case "during":
      return PERIOD_LABEL[(value as unknown as Within).period];
    case "onDay":
      return `on ${(value as unknown as OnDay).day}`;
  }
}

// ------------------------------------------------------------------------------------------------
// Reading a date written in words.

const UNIT_WORDS: [RegExp, Unit][] = [
  [/^(m|mins?|minutes?)$/, "minute"],
  [/^(h|hrs?|hours?)$/, "hour"],
  [/^(d|days?)$/, "day"],
  [/^(w|weeks?)$/, "week"],
  [/^(months?)$/, "month"],
  [/^(y|years?)$/, "year"],
];

const PERIOD_WORDS: [RegExp, Period][] = [
  [/^today$/, "today"],
  [/^yesterday$/, "yesterday"],
  [/^this week$/, "thisWeek"],
  [/^(last|previous) week$/, "lastWeek"],
  [/^this month$/, "thisMonth"],
  [/^(last|previous) month$/, "lastMonth"],
  [/^this year$/, "thisYear"],
  [/^(last|previous) year$/, "lastYear"],
];

function unitOf(word: string): Unit | null {
  return UNIT_WORDS.find(([pattern]) => pattern.test(word))?.[1] ?? null;
}

export interface ReadDate {
  operator: DateOperator;
  value: EJson;
}

// "last 7 days", "this month", "older than 2 years", "2026-10-15"…
// Returns null for anything else.
export function readDateWords(text: string): ReadDate | null {
  const words = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!words) return null;

  if (dayStart(words)) return { operator: "onDay", value: { day: words } };

  const period = PERIOD_WORDS.find(([pattern]) => pattern.test(words))?.[1];
  if (period) return { operator: "during", value: { period } };

  const older = /^(?:older than|more than|over)\s+(\d+)\s*([a-z]+)(?:\s+ago)?$/.exec(words);
  if (older) {
    const unit = unitOf(older[2]);
    const amount = Number(older[1]);
    if (unit && amount > 0) return { operator: "olderThan", value: { amount, unit } };
  }

  const within = /^(?:(?:in the )?(?:last|past))?\s*(\d+)\s*([a-z]+)$/.exec(words);

  if (within) {
    const unit = unitOf(within[2]);
    const amount = Number(within[1]);
    if (unit && amount > 0) return { operator: "within", value: { amount, unit } };
  }

  // "last hour", "past day": one of the unit.
  const single = /^(?:in the )?(?:last|past)\s+([a-z]+)$/.exec(words);
  if (single) {
    const unit = unitOf(single[1]);
    if (unit) return { operator: "within", value: { amount: 1, unit } };
  }

  return null;
}
