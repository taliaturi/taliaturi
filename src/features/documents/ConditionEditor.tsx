import { Command } from "cmdk";
import { ChevronDown } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/field";
import type { EJson, FieldValues } from "../../services/mongoApiService";
import {
  isTextOperator,
  kindOfField,
  kindOfValue,
  needsValue,
  OPERATOR_LABEL,
  operatorsFor,
  parseValue,
  valueToText,
  type Condition,
  type FieldInfo,
  type Operator,
  type ValueKind,
} from "./filter";
import { DateWords, RelativeDateFields } from "./RelativeDateFields";
import { defaultDateValue, isDateOperator, isValidDateValue, type ReadDate } from "./relativeDates";
import { ValueSuggestions } from "./ValueSuggestions";

const selectClass = "h-8 rounded-md border bg-app px-2 text-[13px] text-fg focus-visible:border-accent focus-visible:outline-none";

const KIND_LABEL: Record<Exclude<ValueKind, "raw">, string> = {
  auto: "Auto",
  string: "Text",
  number: "Number",
  boolean: "Boolean",
  date: "Date",
  objectId: "ObjectId",
  null: "Null",
};

function FieldPicker({ fields, onPick }: { fields: FieldInfo[]; onPick: (path: string) => void }) {
  const [search, setSearch] = useState("");
  const typed = search.trim();
  const custom = typed && !fields.some((field) => field.path === typed) ? typed : null;

  return (
    <Command label="Choose a field" className="w-80">
      <Command.Input
        autoFocus
        value={search}
        onValueChange={setSearch}
        placeholder="Field name…"
        className="h-9 w-full border-b bg-transparent px-3 font-mono text-xs text-fg placeholder:font-sans placeholder:text-subtle focus-visible:outline-none"
      />
      <Command.List className="max-h-64 overflow-y-auto p-1">
        {fields.map((field) => (
          <Command.Item
            key={field.path}
            value={field.path}
            onSelect={() => onPick(field.path)}
            className="flex h-7 cursor-pointer items-center justify-between gap-3 rounded px-2 font-mono text-xs data-[selected=true]:bg-selected"
          >
            <span className="truncate">{field.path}</span>
            <span className="shrink-0 font-sans text-xs text-subtle">{field.types.join(", ")}</span>
          </Command.Item>
        ))}
        {custom && (
          // The prefix ranks this below real fields, so Enter prefers a suggestion when one matches.
          <Command.Item
            value={`use custom field ${custom}`}
            onSelect={() => onPick(custom)}
            className="flex h-7 cursor-pointer items-center rounded px-2 text-xs text-muted data-[selected=true]:bg-selected"
          >
            Use field “<span className="font-mono text-fg">{custom}</span>”
          </Command.Item>
        )}
        {fields.length === 0 && !custom && (
          <p className="px-2 py-3 text-xs text-muted">No fields seen yet. Type a field name.</p>
        )}
      </Command.List>
    </Command>
  );
}

interface ConditionEditorProps {
  fields: FieldInfo[];
  initial?: Condition;
  onSubmit: (condition: Omit<Condition, "id">) => void;
  // Lists the values a field holds in the documents the rest of the filter matches.
  suggestValues?: (field: string) => Promise<FieldValues>;
}

export function ConditionEditor({ fields, initial, onSubmit, suggestValues }: ConditionEditorProps) {
  const initialKind: ValueKind = initial
    ? isTextOperator(initial.operator)
      ? "string"
      : isDateOperator(initial.operator)
        ? "date"
        : kindOfValue(initial.value)
    : "auto";

  const [field, setField] = useState<string | null>(initial?.field ?? null);
  const [operator, setOperator] = useState<Operator>(initial?.operator ?? "eq");
  const [kind, setKind] = useState<ValueKind>(initialKind);
  const [text, setText] = useState(initial && needsValue(initial.operator) ? valueToText(initial.value, initialKind) : "");
  const [error, setError] = useState<string | null>(null);
  // The value of a date kept in words, separate from the typed text so that switching back and forth keeps both.
  const [dateValue, setDateValue] = useState<EJson>(() =>
    initial && isDateOperator(initial.operator) ? initial.value : defaultDateValue("within"),
  );

  const changeOperator = (next: Operator) => {
    setOperator(next);
    setError(null);
    // Keep the amount when going between "in the last" and "older than"; anything else starts afresh.
    if (isDateOperator(next) && !isValidDateValue(next, dateValue)) setDateValue(defaultDateValue(next));
  };

  const readDate = ({ operator: next, value }: ReadDate) => {
    setOperator(next);
    setDateValue(value);
    setError(null);
  };

  if (field === null) {
    return (
      <FieldPicker
        fields={fields}
        onPick={(path) => {
          setField(path);

          // A different field may hold a different type: start from what its documents show.
          if (path !== initial?.field) {
            const nextKind = kindOfField(fields, path);
            setKind(nextKind);
            setText("");

            if (nextKind === "date" && !isDateOperator(operator)) {
              // An exact timestamp rarely matches anything; a span of time is what a date filter usually wants.
              setOperator("within");
              setDateValue(defaultDateValue("within"));
            } else if (!operatorsFor(nextKind).includes(operator)) {
              setOperator("eq");
            }
          }
        }}
      />
    );
  }

  const operators = operatorsFor(kind);
  const textSearch = isTextOperator(operator);
  // Picking a value is "is" or "is not" that exact value, type included.
  const suggesting = suggestValues && (operator === "eq" || operator === "ne") && kind !== "raw" && kind !== "null";

  const changeKind = (next: ValueKind) => {
    setKind(next);
    setText("");
    setError(null);
    if (!operatorsFor(next).includes(operator)) setOperator("eq");
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();

    if (!needsValue(operator)) {
      onSubmit({ field, operator, value: null });
    } else if (isDateOperator(operator)) {
      if (isValidDateValue(operator, dateValue)) {
        onSubmit({ field, operator, value: dateValue });
      } else {
        setError("Enter a whole number greater than zero, or a valid day");
      }
    } else if (textSearch) {
      if (text === "") {
        setError("Enter the text to search for");
      } else {
        onSubmit({ field, operator, value: text });
      }
    } else if (kind === "raw" && initial) {
      onSubmit({ field, operator, value: initial.value });
    } else {
      // The boolean select shows "true" before the user touches it.
      const input = kind === "boolean" && text === "" ? "true" : text;
      const parsed = parseValue(input, kind === "raw" ? "auto" : kind);

      if (parsed.ok) {
        onSubmit({ field, operator, value: parsed.value });
      } else {
        setError(parsed.error);
      }
    }
  };

  const renderValue = () => {
    if (isDateOperator(operator)) {
      return <RelativeDateFields operator={operator} value={dateValue} onChange={setDateValue} />;
    }

    if (textSearch) {
      return <Input autoFocus aria-label="Text" value={text} onChange={(event) => setText(event.target.value)} placeholder="Text" />;
    }

    switch (kind) {
      case "raw":
        return (
          <div className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs">
            <span className="truncate font-mono text-muted">{text}</span>
            <button type="button" className="shrink-0 text-accent hover:underline" onClick={() => changeKind("auto")}>
              Change
            </button>
          </div>
        );
      case "null":
        return null;
      case "boolean":
        return (
          <select
            aria-label="Value"
            className={`${selectClass} w-full`}
            value={text || "true"}
            onChange={(event) => setText(event.target.value)}
          >
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
        );
      case "date":
        return (
          <Input
            aria-label="Date"
            type="datetime-local"
            step="0.001"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        );
      default:
        return (
          <Input
            autoFocus
            aria-label="Value"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={kind === "objectId" ? "24 hex characters" : kind === "number" ? "Number" : "Value"}
            spellCheck={false}
            className="font-mono text-xs"
          />
        );
    }
  };

  return (
    <form onSubmit={handleSubmit} className="w-80 space-y-2 p-3">
      <button
        type="button"
        onClick={() => setField(null)}
        className="flex max-w-full items-center gap-1 rounded font-mono text-xs font-medium hover:text-accent"
        title="Change field"
      >
        <span className="truncate">{field}</span>
        <ChevronDown className="size-3.5 shrink-0 text-subtle" />
      </button>

      <div className="flex gap-2">
        <select
          aria-label="Operator"
          className={`${selectClass} min-w-0 flex-1`}
          value={operator}
          onChange={(event) => changeOperator(event.target.value as Operator)}
        >
          {operators.map((option) => (
            <option key={option} value={option}>
              {OPERATOR_LABEL[option]}
            </option>
          ))}
        </select>
        {needsValue(operator) && !textSearch && kind !== "raw" && (
          <select
            aria-label="Value type"
            className={`${selectClass} w-28 shrink-0`}
            value={kind}
            onChange={(event) => changeKind(event.target.value as ValueKind)}
          >
            {(Object.keys(KIND_LABEL) as (keyof typeof KIND_LABEL)[]).map((option) => (
              <option key={option} value={option}>
                {KIND_LABEL[option]}
              </option>
            ))}
          </select>
        )}
      </div>

      {kind === "date" && needsValue(operator) && <DateWords onRead={readDate} />}
      {needsValue(operator) && renderValue()}
      {error && <p className="text-xs text-danger">{error}</p>}
      {suggesting && (
        <ValueSuggestions
          field={field}
          load={suggestValues}
          typed={kind === "boolean" ? "" : text}
          onPick={(value) => onSubmit({ field, operator, value })}
        />
      )}

      <div className="flex justify-end pt-1">
        <Button type="submit" variant="primary">
          Apply
        </Button>
      </div>
    </form>
  );
}
