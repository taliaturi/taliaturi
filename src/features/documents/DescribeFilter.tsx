import { useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/field";
import type { FieldInfo } from "./filter";
import { readFilter, type ReadFilter } from "./naturalFilter";
import { describeState } from "./savedFilters";

interface DescribeFilterProps {
  fields: FieldInfo[];
  // Why the conditions can't be added to the current filter, if they can't.
  blocked: string | null;
  onAdd: (read: ReadFilter) => void;
}

const EXAMPLE = "status is active and total over 100, created in the last 7 days, sorted by total descending";

// A filter written as a sentence, shown back as conditions before it is applied.
export function DescribeFilter({ fields, blocked, onAdd }: DescribeFilterProps) {
  const [text, setText] = useState("");
  const read = readFilter(text, fields);
  const understood = read.items.length > 0 || read.sort !== null;
  const ready = understood && read.notUnderstood.length === 0 && blocked === null;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) onAdd(read);
  };

  return (
    <form onSubmit={handleSubmit} className="w-[460px] space-y-2 p-3">
      <Input
        autoFocus
        aria-label="Filter in words"
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={EXAMPLE}
        spellCheck={false}
        className="text-xs"
      />

      <div className="min-h-10 space-y-1 text-xs" role="status">
        {text.trim() === "" ? (
          <p className="text-subtle">
            Write field names as they appear, with is, is not, over, under, between, contains, exists, is missing, dates
            such as last 7 days or this month, or and to combine, and sorted by at the end.
          </p>
        ) : (
          <>
            {understood && (
              <p className="break-words">
                <span className="text-muted">Reads as </span>
                <span className="font-mono">{describeState({ conditions: read.items, match: "all", sort: read.sort })}</span>
              </p>
            )}
            {read.notUnderstood.length > 0 && (
              <p className="break-words text-danger">
                Not understood: {read.notUnderstood.map((part) => `“${part}”`).join(", ")}. Check the field names.
              </p>
            )}
            {understood && blocked && <p className="text-danger">{blocked}</p>}
          </>
        )}
      </div>

      <div className="flex justify-end">
        <Button type="submit" variant="primary" disabled={!ready}>
          Add to filter
        </Button>
      </div>
    </form>
  );
}
