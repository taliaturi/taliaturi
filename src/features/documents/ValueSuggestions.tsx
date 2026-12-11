import { useEffect, useRef, useState } from "react";
import { classify, summarize } from "../../lib/ejson";
import { errorMessage, LOCALE } from "../../lib/format";
import type { EJson, FieldValues } from "../../services/mongoApiService";
import { ChipValue } from "./FilterBar";

const MAX_SHOWN = 20;

type Loaded = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; values: FieldValues };

interface ValueSuggestionsProps {
  field: string;
  // Lists the values of a field among the documents the rest of the filter matches.
  load: (field: string) => Promise<FieldValues>;
  // What has been typed as the value so far; narrows the list.
  typed: string;
  onPick: (value: EJson) => void;
}

const textOf = (value: EJson) => summarize(classify(value)).toLowerCase();

// The most frequent values of a field, with how many documents hold each.
export function ValueSuggestions({ field, load, typed, onPick }: ValueSuggestionsProps) {
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  // Callers pass a new function on every render; the values only need loading again for a new field.
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let cancelled = false;
    setLoaded({ status: "loading" });

    loadRef.current(field)
      .then((values) => {
        if (!cancelled) setLoaded({ status: "ready", values });
      })
      .catch((cause) => {
        if (!cancelled) setLoaded({ status: "error", message: errorMessage(cause, "Failed to list the values") });
      });

    return () => {
      cancelled = true;
    };
  }, [field]);

  if (loaded.status === "loading") {
    return <p className="text-xs text-subtle">Looking for values…</p>;
  }

  if (loaded.status === "error") {
    return <p className="text-xs break-words text-danger">{loaded.message}</p>;
  }

  const { values, scanned } = loaded.values;
  const needle = typed.trim().toLowerCase();
  const matching = needle ? values.filter((entry) => textOf(entry.value).includes(needle)) : values;

  if (values.length === 0) {
    return <p className="text-xs text-subtle">No values here: the field is missing, null or empty in these documents.</p>;
  }

  return (
    <div className="space-y-1">
      <p className="text-xs text-subtle">
        {scanned === null
          ? "Values in the current results"
          : `Values among the first ${scanned.toLocaleString(LOCALE)} matching documents`}
      </p>
      <div role="listbox" aria-label={`Values of ${field}`} className="max-h-48 overflow-y-auto rounded-md border">
        {matching.slice(0, MAX_SHOWN).map((entry) => (
          <button
            key={JSON.stringify(entry.value)}
            type="button"
            role="option"
            aria-selected={false}
            title="Filter on this value"
            onClick={() => onPick(entry.value)}
            className="flex h-7 w-full items-center justify-between gap-3 px-2 text-left font-mono text-xs hover:bg-hover"
          >
            <span className="min-w-0 truncate">
              <ChipValue value={entry.value} />
            </span>
            <span className="shrink-0 font-sans text-xs text-subtle tabular-nums">{entry.count.toLocaleString(LOCALE)}</span>
          </button>
        ))}
        {matching.length === 0 && <p className="px-2 py-1.5 text-xs text-subtle">None of the most frequent values match.</p>}
      </div>
    </div>
  );
}
