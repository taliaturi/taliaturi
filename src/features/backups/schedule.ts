import type { BackupSchedule } from "../../services/mongoApiService";
import { LOCALE } from "../../lib/format";

// Monday first, as the backend counts them.
export const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

export function describeSchedule(schedule: BackupSchedule): string {
  switch (schedule.every) {
    case "hours":
      return schedule.hours === 1 ? "Every hour" : `Every ${schedule.hours} hours`;
    case "day":
      return `Every day at ${schedule.at}`;
    case "week":
      return `Every ${WEEKDAYS[schedule.day] ?? "week"} at ${schedule.at}`;
  }
}

const pad = (value: number) => String(value).padStart(2, "0");
const timeOf = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

// A moment in words, near ones by their day: "today at 02:00", "yesterday at 14:30", "on 12 Oct at 02:00".
export function describeMoment(millis: number, now = new Date()): string {
  const date = new Date(millis);
  const days = Math.round((dayStart(date) - dayStart(now)) / 86_400_000);
  const time = timeOf(date);

  if (days === 0) return `today at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  if (days === -1) return `yesterday at ${time}`;

  const day = date.toLocaleDateString(LOCALE, {
    day: "numeric",
    month: "short",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
  return `on ${day} at ${time}`;
}

// What the schedule form edits: every field of every kind, so switching kind keeps what was typed.
export interface ScheduleDraft {
  every: BackupSchedule["every"];
  hours: string;
  at: string;
  day: number;
}

export const DEFAULT_DRAFT: ScheduleDraft = { every: "day", hours: "6", at: "02:00", day: 0 };

export function toDraft(schedule: BackupSchedule): ScheduleDraft {
  return {
    ...DEFAULT_DRAFT,
    every: schedule.every,
    ...(schedule.every === "hours" ? { hours: String(schedule.hours) } : { at: schedule.at }),
    ...(schedule.every === "week" ? { day: schedule.day } : {}),
  };
}

// The schedule the draft describes, or why it can't be one.
export function fromDraft(draft: ScheduleDraft): { schedule: BackupSchedule } | { problem: string } {
  if (draft.every === "hours") {
    const hours = Number(draft.hours);
    return /^\d+$/.test(draft.hours.trim()) && hours >= 1 && hours <= 168
      ? { schedule: { every: "hours", hours } }
      : { problem: "Back up every 1 to 168 hours" };
  }

  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.at)) return { problem: "Enter the time, e.g. 02:30" };

  return draft.every === "day"
    ? { schedule: { every: "day", at: draft.at } }
    : { schedule: { every: "week", day: draft.day, at: draft.at } };
}
