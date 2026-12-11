import { useSyncExternalStore } from "react";
import { readStored, writeStored } from "./storage";

// How dates are shown: in this computer's time zone, or in UTC as MongoDB stores them.
export type DateZone = "local" | "utc";

const STORAGE_KEY = "dateZone";
const listeners = new Set<() => void>();
let zone: DateZone = readStored(STORAGE_KEY) === "utc" ? "utc" : "local";

export function setDateZone(next: DateZone): void {
  zone = next;
  writeStored(STORAGE_KEY, next);
  listeners.forEach((listener) => listener());
}

export function useDateZone(): DateZone {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => zone,
  );
}

const pad = (value: number, length = 2) => String(value).padStart(length, "0");

// "+01:00" for a date in this time zone.
function offsetOf(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  const sign = minutes < 0 ? "-" : "+";
  return `${sign}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;
}

// An ISO date as shown in local time, "2023-11-14 23:13:20", with milliseconds only when it has
// some; anything that isn't an ISO date with a time zone comes back as it is.
export function localDate(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(iso)) return iso;

  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;

  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const millis = date.getMilliseconds() ? `.${pad(date.getMilliseconds(), 3)}` : "";
  return `${day} ${time}${millis}`;
}

// What a date value shows, and the line that explains it on hover.
export function displayDate(iso: string, shown: DateZone): { text: string; hint: string } {
  const local = localDate(iso);
  if (shown === "utc" || local === iso) return { text: iso, hint: `${iso} (UTC)` };
  return { text: local, hint: `Local time (UTC${offsetOf(new Date(iso))}); in UTC ${iso}` };
}
