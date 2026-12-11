import { describe, expect, it } from "vitest";
import { DEFAULT_DRAFT, describeMoment, describeSchedule, fromDraft, toDraft } from "./schedule";

describe("backup schedules", () => {
  it("says when a plan runs", () => {
    expect(describeSchedule({ every: "hours", hours: 1 })).toBe("Every hour");
    expect(describeSchedule({ every: "hours", hours: 6 })).toBe("Every 6 hours");
    expect(describeSchedule({ every: "day", at: "02:00" })).toBe("Every day at 02:00");
    expect(describeSchedule({ every: "week", day: 6, at: "04:15" })).toBe("Every Sunday at 04:15");
  });

  it("names near moments by their day", () => {
    const now = new Date(2026, 9, 17, 12, 0);

    expect(describeMoment(new Date(2026, 9, 17, 2, 0).getTime(), now)).toBe("today at 02:00");
    expect(describeMoment(new Date(2026, 9, 18, 2, 0).getTime(), now)).toBe("tomorrow at 02:00");
    expect(describeMoment(new Date(2026, 9, 16, 23, 5).getTime(), now)).toBe("yesterday at 23:05");
    expect(describeMoment(new Date(2026, 9, 12, 2, 0).getTime(), now)).toBe("on 12 Oct at 02:00");
    expect(describeMoment(new Date(2025, 0, 3, 2, 0).getTime(), now)).toBe("on 3 Jan 2025 at 02:00");
  });

  it("turns the form into a schedule and back", () => {
    expect(fromDraft({ ...DEFAULT_DRAFT, every: "hours", hours: "12" })).toEqual({
      schedule: { every: "hours", hours: 12 },
    });
    expect(fromDraft({ ...DEFAULT_DRAFT, every: "week", day: 2, at: "23:59" })).toEqual({
      schedule: { every: "week", day: 2, at: "23:59" },
    });
    expect(fromDraft({ ...DEFAULT_DRAFT, every: "hours", hours: "0" })).toHaveProperty("problem");
    expect(fromDraft({ ...DEFAULT_DRAFT, every: "hours", hours: "2.5" })).toHaveProperty("problem");
    expect(fromDraft({ ...DEFAULT_DRAFT, at: "24:00" })).toHaveProperty("problem");

    expect(toDraft({ every: "week", day: 4, at: "03:30" })).toEqual({ every: "week", hours: "6", at: "03:30", day: 4 });
    expect(toDraft({ every: "hours", hours: 3 })).toEqual({ ...DEFAULT_DRAFT, every: "hours", hours: "3" });
  });
});
