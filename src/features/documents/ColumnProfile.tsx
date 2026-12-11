import { TriangleAlert } from "lucide-react";
import { useSyncExternalStore } from "react";
import { classify, summarize } from "../../lib/ejson";
import { readStored, writeStored } from "../../lib/storage";
import type { ColumnProfile, EJson } from "../../services/mongoApiService";
import { LOCALE } from "../../lib/format";

// Whether the table's headers show how each column's values spread. On unless turned off.
const SETTING_KEY = "taliaturi.columnProfiles";
const listeners = new Set<() => void>();
let enabled = readStored(SETTING_KEY) !== "false";

export function setColumnProfiles(next: boolean): void {
  enabled = next;
  writeStored(SETTING_KEY, String(next));
  listeners.forEach((listener) => listener());
}

export function useColumnProfilesSetting(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => enabled,
  );
}

const percent = (part: number, whole: number) => (whole === 0 ? 0 : Math.round((part / whole) * 100));
const short = (value: EJson) => {
  const text = summarize(classify(value));
  return text.length > 40 ? `${text.slice(0, 39)}…` : text;
};

// A band's bounds as a value of the field's kind, to filter on.
// Whole numbers get whole bounds: the band from 33.5 to 38.7 holds 34 to 38, so it runs from 34 to before 39.
const bound = (kind: "number" | "date", value: number, whole: boolean): EJson =>
  kind === "date" ? { $date: { $numberLong: String(Math.round(value)) } } : whole ? Math.ceil(value) : value;
const boundText = (kind: "number" | "date", value: number) =>
  kind === "date" ? new Date(value).toLocaleDateString(LOCALE) : Number(value.toPrecision(4)).toLocaleString(LOCALE);

// In a few words: how many have it, of which types, how many different values.
export function describeProfile(profile: ColumnProfile): string {
  const types = profile.types.map(([type, count]) => `${type} ${percent(count, profile.present)}%`).join(", ");
  return [
    `In ${percent(profile.present, profile.documents)}% of ${profile.documents.toLocaleString(LOCALE)} sampled documents`,
    types,
    `${profile.distinct.toLocaleString(LOCALE)} different value${profile.distinct === 1 ? "" : "s"}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

// Ranges of a value filter: a value, or a band of a histogram.
export type ProfilePick = { kind: "value"; value: EJson } | { kind: "range"; from: EJson; to: EJson; last: boolean };

interface ColumnProfileStripProps {
  profile: ColumnProfile;
  onPick: (pick: ProfilePick) => void;
}

// Under a column's name: a histogram of its numbers or dates, or its most frequent values side by side, each a
// share of the documents having the field; then how many have it, and a mark when its types are mixed.
export function ColumnProfileStrip({ profile, onPick }: ColumnProfileStripProps) {
  const { histogram, present } = profile;
  const meaningfulTypes = profile.types.filter(([type]) => type !== "null");
  const mixed =
    meaningfulTypes.length > 1 &&
    !meaningfulTypes.every(([type]) => ["int", "long", "double", "decimal"].includes(type));
  const highest = histogram ? Math.max(...histogram.counts, 1) : 1;
  const whole = meaningfulTypes.every(([type]) => type === "int" || type === "long");
  const shown = profile.top.reduce((sum, item) => sum + item.count, 0);
  // Values that hardly ever repeat, such as e-mail addresses: their shares would say nothing.
  const scattered = !histogram && present > 0 && (profile.top[0]?.count ?? 0) / present < 0.05;

  return (
    <div className="flex h-4 items-center gap-1.5 pr-2 pb-1 pl-2.5" title={describeProfile(profile)}>
      <div className="flex h-3 min-w-0 flex-1 items-end gap-px">
        {present === 0 ? (
          <span className="text-xs leading-none text-subtle">not in the sample</span>
        ) : scattered ? (
          <span className="truncate text-xs leading-none text-subtle">
            {profile.distinct.toLocaleString(LOCALE)} different values
          </span>
        ) : histogram ? (
          histogram.counts.map((count, index) => {
            const width = (histogram.max - histogram.min) / histogram.counts.length;
            const from = histogram.min + width * index;
            const to = index === histogram.counts.length - 1 ? histogram.max : from + width;
            const kind = histogram.kind;
            const last = index === histogram.counts.length - 1;
            return (
              <button
                key={index}
                type="button"
                aria-label={`${count} from ${boundText(kind, from)} to ${boundText(kind, to)}: filter to them`}
                title={`${count.toLocaleString(LOCALE)} from ${boundText(kind, from)} to ${boundText(kind, to)}. Click to filter.`}
                onClick={(event) => {
                  event.stopPropagation();
                  onPick({
                    kind: "range",
                    from: bound(kind, from, whole),
                    to: last ? bound(kind, to, false) : bound(kind, to, whole),
                    last,
                  });
                }}
                className="group/bar flex h-full min-w-0 flex-1 items-end"
              >
                <span
                  className="w-full rounded-t-[1px] bg-accent/60 group-hover/bar:bg-accent"
                  style={{ height: count === 0 ? 0 : `${Math.max((count / highest) * 100, 12)}%` }}
                />
              </button>
            );
          })
        ) : (
          <>
            {profile.top.map((item, index) => (
              <button
                key={index}
                type="button"
                aria-label={`${short(item.value)}: ${item.count}, filter to it`}
                title={`${short(item.value)} · ${item.count.toLocaleString(LOCALE)} (${percent(item.count, present)}%). Click to filter.`}
                onClick={(event) => {
                  event.stopPropagation();
                  onPick({ kind: "value", value: item.value });
                }}
                className="h-full min-w-[3px] rounded-[1px] hover:!opacity-100"
                style={{
                  width: `${(item.count / present) * 100}%`,
                  background: "var(--accent)",
                  opacity: 0.85 - index * 0.15,
                }}
              />
            ))}
            {shown < present && (
              <span
                className="h-full flex-1 rounded-[1px] bg-hover"
                title={`${(present - shown).toLocaleString(LOCALE)} with ${profile.distinct - profile.top.length} other values`}
              />
            )}
          </>
        )}
      </div>
      {mixed && <TriangleAlert className="size-3 shrink-0 text-subtle" aria-label="Values of different types" />}
      {present < profile.documents && (
        <span className="shrink-0 text-xs leading-none text-subtle tabular-nums">
          {percent(present, profile.documents)}%
        </span>
      )}
    </div>
  );
}
