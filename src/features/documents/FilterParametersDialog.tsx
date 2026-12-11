import { useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import type { EJson } from "../../services/mongoApiService";
import { ANY_FIELD, kindOfValue, OPERATOR_LABEL, parseValue, valueToText, type ValueKind } from "./filter";
import { asksOf, fillAsks, type ConditionKey } from "./filterParameters";
import type { FilterState } from "./savedFilters";

interface FilterParametersDialogProps {
  // A saved filter with questions in it.
  state: FilterState;
  // The saved filter's name, when known.
  name: string | null;
  onApply: (state: FilterState) => void;
  onClose: () => void;
}

type Typed = Exclude<ValueKind, "raw" | "auto" | "null">;

const PLACEHOLDER: Partial<Record<Typed, string>> = {
  number: "A number",
  objectId: "24 hexadecimal characters",
};

// Asks for the values of a saved filter's questions, offering the ones it was saved with.
export function FilterParametersDialog({ state, name, onApply, onClose }: FilterParametersDialogProps) {
  const asks = asksOf(state);
  const kinds = Object.fromEntries(asks.map(({ key, condition }) => [key, kindOfValue(condition.value) as Typed]));
  const [texts, setTexts] = useState<Record<ConditionKey, string>>(() =>
    Object.fromEntries(asks.map(({ key, condition }) => [key, valueToText(condition.value, kinds[key])])),
  );
  const [errors, setErrors] = useState<Record<ConditionKey, string>>({});

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();

    const values: Record<ConditionKey, EJson> = {};
    const failed: Record<ConditionKey, string> = {};

    for (const { key } of asks) {
      const kind = kinds[key];
      const text = texts[key] ?? "";

      if (kind !== "string" && text.trim() === "") {
        failed[key] = "Enter a value";
        continue;
      }

      const parsed = parseValue(text, kind);
      if (parsed.ok) values[key] = parsed.value;
      else failed[key] = parsed.error;
    }

    setErrors(failed);
    if (Object.keys(failed).length > 0) return;

    onApply(fillAsks(state, values));
    onClose();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={name ? `Apply ${name}` : "Apply the saved filter"}
      description="This filter asks for some of its values each time. The ones it was saved with are filled in."
    >
      <form onSubmit={handleSubmit} className="space-y-4 px-5 py-4 text-xs">
        {asks.map(({ key, condition }, index) => {
          const kind = kinds[key];
          const id = `filter-parameter-${index}`;
          const set = (text: string) => setTexts((current) => ({ ...current, [key]: text }));

          return (
            <div key={key} className="space-y-1">
              <Label htmlFor={id}>
                {condition.ask}
                <span className="ml-1.5 font-mono font-normal text-subtle">
                  {condition.field === ANY_FIELD ? "any field" : condition.field} {OPERATOR_LABEL[condition.operator]} ?
                </span>
              </Label>
              {kind === "boolean" ? (
                <select
                  id={id}
                  value={texts[key]}
                  onChange={(event) => set(event.target.value)}
                  className="h-8 w-full rounded-md border bg-panel px-2"
                >
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : (
                <Input
                  id={id}
                  type={kind === "date" ? "datetime-local" : "text"}
                  step={kind === "date" ? "0.001" : undefined}
                  autoFocus={index === 0}
                  value={texts[key] ?? ""}
                  placeholder={PLACEHOLDER[kind]}
                  onChange={(event) => set(event.target.value)}
                  className="h-8 font-mono text-xs"
                />
              )}
              {errors[key] && <p className="text-danger">{errors[key]}</p>}
            </div>
          );
        })}

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary">
            Apply
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
