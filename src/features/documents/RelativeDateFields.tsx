import { useState } from "react";
import { Input } from "../../components/ui/field";
import type { EJson } from "../../services/mongoApiService";
import {
  dateRange,
  PERIOD_LABEL,
  PERIODS,
  readDateWords,
  UNITS,
  type DateOperator,
  type Period,
  type ReadDate,
  type Unit,
} from "./relativeDates";
import { LOCALE } from "../../lib/format";

const selectClass = "h-8 rounded-md border bg-app px-2 text-[13px] text-fg focus-visible:border-accent focus-visible:outline-none";

const PRESETS: { label: string; read: ReadDate }[] = [
  { label: "Today", read: { operator: "during", value: { period: "today" } } },
  { label: "Last 7 days", read: { operator: "within", value: { amount: 7, unit: "day" } } },
  { label: "Last 30 days", read: { operator: "within", value: { amount: 30, unit: "day" } } },
  { label: "This month", read: { operator: "during", value: { period: "thisMonth" } } },
];

const formatDate = (date: Date) => date.toLocaleString(LOCALE, { dateStyle: "medium", timeStyle: "short" });

// The dates a condition stands for right now, so that "this week" can be checked at a glance.
function rangeText(operator: DateOperator, value: EJson): string | null {
  const range = dateRange(operator, value);
  if (!range) return null;

  if (range.from && range.until) return `From ${formatDate(range.from)} to just before ${formatDate(range.until)}`;
  if (range.from) return `From ${formatDate(range.from)} until now`;
  return range.until ? `Before ${formatDate(range.until)}` : null;
}

interface DateWordsProps {
  // Applies what was typed, once it reads as a date.
  onRead: (read: ReadDate) => void;
}

// A box to write the date in words, plus the most common choices as buttons.
export function DateWords({ onRead }: DateWordsProps) {
  const [words, setWords] = useState("");
  const understood = words.trim() === "" || readDateWords(words) !== null;

  return (
    <div className="space-y-1.5">
      <Input
        autoFocus
        aria-label="Date in words"
        value={words}
        onChange={(event) => {
          setWords(event.target.value);
          const read = readDateWords(event.target.value);
          if (read) onRead(read);
        }}
        placeholder="Type it: last 7 days, this month, 2026-10-15"
        spellCheck={false}
        className="text-xs"
      />
      {!understood && (
        <p className="text-xs text-danger">Not understood. Try: last 7 days, yesterday, this week, older than 30 days.</p>
      )}
      <div className="flex flex-wrap gap-1">
        {PRESETS.map((preset) => (
          <button
            key={preset.label}
            type="button"
            className="rounded border px-1.5 py-0.5 text-xs text-muted hover:bg-hover hover:text-fg"
            onClick={() => {
              setWords("");
              onRead(preset.read);
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>
    </div>
  );
}

interface RelativeDateFieldsProps {
  operator: DateOperator;
  value: EJson;
  onChange: (value: EJson) => void;
}

const record = (value: EJson) => (typeof value === "object" && value !== null && !Array.isArray(value) ? value : {});

// The controls for a date kept in words: an amount and a unit, a calendar period, or a day.
export function RelativeDateFields({ operator, value, onChange }: RelativeDateFieldsProps) {
  const current = record(value);
  const range = rangeText(operator, value);

  const controls = () => {
    switch (operator) {
      case "within":
      case "olderThan": {
        const amount = typeof current.amount === "number" ? current.amount : 1;
        const unit = (typeof current.unit === "string" ? current.unit : "day") as Unit;

        return (
          <div className="flex gap-2">
            <Input
              aria-label="Amount"
              type="number"
              min={1}
              step={1}
              value={amount}
              onChange={(event) => onChange({ amount: Number(event.target.value), unit })}
              className="w-20 shrink-0"
            />
            <select
              aria-label="Unit"
              className={`${selectClass} min-w-0 flex-1`}
              value={unit}
              onChange={(event) => onChange({ amount, unit: event.target.value })}
            >
              {UNITS.map((option) => (
                <option key={option} value={option}>
                  {amount === 1 ? option : `${option}s`}
                </option>
              ))}
            </select>
          </div>
        );
      }
      case "during":
        return (
          <select
            aria-label="Period"
            className={`${selectClass} w-full`}
            value={typeof current.period === "string" ? current.period : "today"}
            onChange={(event) => onChange({ period: event.target.value as Period })}
          >
            {PERIODS.map((period) => (
              <option key={period} value={period}>
                {PERIOD_LABEL[period]}
              </option>
            ))}
          </select>
        );
      case "onDay":
        return (
          <Input
            aria-label="Day"
            type="date"
            value={typeof current.day === "string" ? current.day : ""}
            onChange={(event) => onChange({ day: event.target.value })}
          />
        );
    }
  };

  return (
    <div className="space-y-1">
      {controls()}
      <p className="text-xs text-subtle">{range ?? "Not a valid date yet"}</p>
    </div>
  );
}
