import { describe, expect, it } from "vitest";
import { dateClause, dateRange, describeDate, isValidDateValue, readDateWords } from "./relativeDates";

// Wednesday 15 October 2026, 14:30 local time.
const now = new Date(2026, 9, 15, 14, 30);
const local = (...parts: number[]) => new Date(parts[0], parts[1], parts[2], parts[3] ?? 0, parts[4] ?? 0);

describe("dateRange", () => {
  it("goes back an amount of time from now", () => {
    expect(dateRange("within", { amount: 7, unit: "day" }, now)).toEqual({ from: local(2026, 9, 8, 14, 30) });
    expect(dateRange("within", { amount: 2, unit: "hour" }, now)).toEqual({ from: local(2026, 9, 15, 12, 30) });
    expect(dateRange("within", { amount: 1, unit: "week" }, now)).toEqual({ from: local(2026, 9, 8, 14, 30) });
    expect(dateRange("olderThan", { amount: 1, unit: "year" }, now)).toEqual({ until: local(2025, 9, 15, 14, 30) });
  });

  it("goes back whole months by the calendar, never past the end of the month", () => {
    expect(dateRange("within", { amount: 1, unit: "month" }, now)).toEqual({ from: local(2026, 8, 15, 14, 30) });
    expect(dateRange("within", { amount: 1, unit: "month" }, local(2026, 2, 31, 9))).toEqual({ from: local(2026, 1, 28, 9) });
  });

  it("covers calendar periods, weeks starting on Monday", () => {
    expect(dateRange("during", { period: "today" }, now)).toEqual({ from: local(2026, 9, 15), until: local(2026, 9, 16) });
    expect(dateRange("during", { period: "yesterday" }, now)).toEqual({ from: local(2026, 9, 14), until: local(2026, 9, 15) });
    expect(dateRange("during", { period: "thisWeek" }, now)).toEqual({ from: local(2026, 9, 12), until: local(2026, 9, 19) });
    expect(dateRange("during", { period: "lastWeek" }, now)).toEqual({ from: local(2026, 9, 5), until: local(2026, 9, 12) });
    expect(dateRange("during", { period: "thisMonth" }, now)).toEqual({ from: local(2026, 9, 1), until: local(2026, 10, 1) });
    expect(dateRange("during", { period: "lastMonth" }, now)).toEqual({ from: local(2026, 8, 1), until: local(2026, 9, 1) });
    expect(dateRange("during", { period: "lastYear" }, now)).toEqual({ from: local(2025, 0, 1), until: local(2026, 0, 1) });
    // A Sunday still belongs to the week that started the Monday before.
    expect(dateRange("during", { period: "thisWeek" }, local(2026, 9, 18, 23))?.from).toEqual(local(2026, 9, 12));
  });

  it("covers a whole day", () => {
    expect(dateRange("onDay", { day: "2026-02-28" }, now)).toEqual({ from: local(2026, 1, 28), until: local(2026, 2, 1) });
  });

  it("refuses values that can't be read", () => {
    expect(dateRange("within", { amount: 0, unit: "day" }, now)).toBeNull();
    expect(dateRange("within", { amount: 1.5, unit: "day" }, now)).toBeNull();
    expect(dateRange("within", { amount: 3, unit: "fortnight" }, now)).toBeNull();
    expect(dateRange("during", { period: "someday" }, now)).toBeNull();
    expect(dateRange("onDay", { day: "2026-02-31" }, now)).toBeNull();
    expect(isValidDateValue("onDay", "2026-01-01")).toBe(false);
  });
});

describe("dateClause", () => {
  it("compares the field with dates", () => {
    expect(dateClause("createdAt", "during", { period: "today" }, now)).toEqual({
      createdAt: {
        $gte: { $date: { $numberLong: String(local(2026, 9, 15).getTime()) } },
        $lt: { $date: { $numberLong: String(local(2026, 9, 16).getTime()) } },
      },
    });
    expect(Object.keys(dateClause("at", "olderThan", { amount: 3, unit: "day" }, now).at as object)).toEqual(["$lt"]);
  });

  it("matches nothing for a value it can't read", () => {
    expect(dateClause("at", "within", { amount: -1, unit: "day" }, now)).toEqual({ $expr: false });
  });
});

describe("describeDate", () => {
  it("says the condition in words", () => {
    expect(describeDate("within", { amount: 7, unit: "day" })).toBe("in the last 7 days");
    expect(describeDate("within", { amount: 1, unit: "hour" })).toBe("in the last hour");
    expect(describeDate("olderThan", { amount: 1, unit: "month" })).toBe("more than 1 month ago");
    expect(describeDate("during", { period: "thisMonth" })).toBe("this month");
    expect(describeDate("onDay", { day: "2026-10-15" })).toBe("on 2026-10-15");
  });
});

describe("readDateWords", () => {
  it("reads amounts of time back from now", () => {
    for (const text of ["last 7 days", "past 7 days", "in the last 7 days", "7 days", "7d"]) {
      expect(readDateWords(text), text).toEqual({ operator: "within", value: { amount: 7, unit: "day" } });
    }

    expect(readDateWords("last 2 weeks")).toEqual({ operator: "within", value: { amount: 2, unit: "week" } });
    expect(readDateWords("3 hrs")).toEqual({ operator: "within", value: { amount: 3, unit: "hour" } });
    expect(readDateWords("last hour")).toEqual({ operator: "within", value: { amount: 1, unit: "hour" } });
    expect(readDateWords("Last  Month")).toEqual({ operator: "during", value: { period: "lastMonth" } });
  });

  it("reads older than", () => {
    expect(readDateWords("older than 30 days")).toEqual({ operator: "olderThan", value: { amount: 30, unit: "day" } });
    expect(readDateWords("more than 2 years ago")).toEqual({ operator: "olderThan", value: { amount: 2, unit: "year" } });
    expect(readDateWords("over 6 months")).toEqual({ operator: "olderThan", value: { amount: 6, unit: "month" } });
  });

  it("reads calendar periods and days", () => {
    expect(readDateWords("today")).toEqual({ operator: "during", value: { period: "today" } });
    expect(readDateWords("yesterday")).toEqual({ operator: "during", value: { period: "yesterday" } });
    expect(readDateWords("this month")).toEqual({ operator: "during", value: { period: "thisMonth" } });
    expect(readDateWords("previous week")).toEqual({ operator: "during", value: { period: "lastWeek" } });
    expect(readDateWords("2026-10-15")).toEqual({ operator: "onDay", value: { day: "2026-10-15" } });
  });

  it("returns null for anything else", () => {
    for (const text of ["", "soon", "last 0 days", "7 fortnights", "2026-13-01", "next week", "ultimi 7 giorni", "ieri"]) {
      expect(readDateWords(text), text).toBeNull();
    }
  });
});
