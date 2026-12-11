import { ChevronRight, CircleCheck, LoaderCircle, Plus, Sparkles, Trash2, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Input, Textarea } from "../../components/ui/field";
import { cn } from "../../lib/cn";
import { errorMessage, LOCALE } from "../../lib/format";
import { formatShell, parseShell, ShellSyntaxError } from "../../lib/shellSyntax";
import { mongoApiService, type EJson } from "../../services/mongoApiService";
import { typeLabel } from "../distribution/distribution";
import {
  ACTIONS,
  allowsNumbers,
  allowsText,
  BSON_TYPES,
  fromValidator,
  LEVELS,
  newRule,
  rulesProblem,
  suggestRules,
  toValidator,
  type FieldRule,
} from "./validationRules";

interface ValidationViewProps {
  connectionId: string;
  database: string;
  collection: string;
  // True while the section is shown: the rules are read then.
  active: boolean;
  locked: boolean;
  production: boolean;
}

type Check =
  { status: "idle" } | { status: "checking" } | { status: "done"; failing: number; total: number; examples: EJson[] };

function RuleRow({
  rule,
  onChange,
  onRemove,
  fields,
}: {
  rule: FieldRule;
  onChange: (rule: FieldRule) => void;
  onRemove: () => void;
  fields: string[];
}) {
  const [open, setOpen] = useState(false);
  const set = (changes: Partial<FieldRule>) => onChange({ ...rule, ...changes });
  const toggleType = (type: string) =>
    set({ types: rule.types.includes(type) ? rule.types.filter((other) => other !== type) : [...rule.types, type] });
  const limits = [
    rule.minimum && `≥ ${rule.minimum}`,
    rule.maximum && `≤ ${rule.maximum}`,
    rule.minLength && `at least ${rule.minLength} characters`,
    rule.maxLength && `at most ${rule.maxLength} characters`,
    rule.pattern && `matches /${rule.pattern}/`,
    rule.allowed.trim() && `one of ${rule.allowed.trim().split("\n").length} values`,
  ].filter(Boolean);

  return (
    <li className="rounded-md border">
      <div className="flex items-center gap-2 px-2 py-1.5">
        <IconButton label={open ? "Hide the limits" : "Show the limits"} onClick={() => setOpen(!open)}>
          <ChevronRight className={cn("transition-transform", open && "rotate-90")} />
        </IconButton>
        <Input
          aria-label="Field"
          list="validation-fields"
          value={rule.field}
          placeholder="field or address.city"
          onChange={(event) => set({ field: event.target.value })}
          className="h-7 w-48 font-mono text-xs"
        />
        <datalist id="validation-fields">
          {fields.map((field) => (
            <option key={field} value={field} />
          ))}
        </datalist>
        <label className="flex items-center gap-1 text-muted">
          <input
            type="checkbox"
            checked={rule.required}
            onChange={(event) => set({ required: event.target.checked })}
            className="accent-[var(--accent)]"
          />
          Required
        </label>
        <span className="min-w-0 flex-1 truncate text-muted">
          {rule.types.length > 0 ? rule.types.map(typeLabel).join(" or ") : "Any type"}
          {limits.length > 0 && ` · ${limits.join(", ")}`}
        </span>
        <IconButton label={`Remove the rule on ${rule.field || "this field"}`} onClick={onRemove}>
          <Trash2 />
        </IconButton>
      </div>
      {open && (
        <div className="space-y-2 border-t px-3 py-2">
          <div className="flex flex-wrap gap-1" role="group" aria-label="Types">
            {BSON_TYPES.map((type) => (
              <button
                key={type}
                type="button"
                aria-pressed={rule.types.includes(type)}
                onClick={() => toggleType(type)}
                className={cn(
                  "rounded border px-1.5 py-0.5",
                  rule.types.includes(type) ? "border-accent bg-selected text-fg" : "text-muted hover:text-fg",
                )}
              >
                {typeLabel(type)}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            {allowsNumbers(rule) && (
              <>
                <label className="text-muted">
                  Smallest
                  <Input
                    value={rule.minimum}
                    onChange={(event) => set({ minimum: event.target.value })}
                    className="mt-0.5 h-7 text-xs"
                  />
                </label>
                <label className="text-muted">
                  Largest
                  <Input
                    value={rule.maximum}
                    onChange={(event) => set({ maximum: event.target.value })}
                    className="mt-0.5 h-7 text-xs"
                  />
                </label>
              </>
            )}
            {allowsText(rule) && (
              <>
                <label className="text-muted">
                  Shortest text
                  <Input
                    value={rule.minLength}
                    onChange={(event) => set({ minLength: event.target.value })}
                    className="mt-0.5 h-7 text-xs"
                  />
                </label>
                <label className="text-muted">
                  Longest text
                  <Input
                    value={rule.maxLength}
                    onChange={(event) => set({ maxLength: event.target.value })}
                    className="mt-0.5 h-7 text-xs"
                  />
                </label>
                <label className="col-span-2 text-muted">
                  Pattern (regular expression)
                  <Input
                    value={rule.pattern}
                    placeholder="^\S+@\S+$"
                    onChange={(event) => set({ pattern: event.target.value })}
                    className="mt-0.5 h-7 font-mono text-xs"
                  />
                </label>
              </>
            )}
            <label className="col-span-2 text-muted">
              Allowed values, one per line
              <Textarea
                rows={2}
                value={rule.allowed}
                onChange={(event) => set({ allowed: event.target.value })}
                className="mt-0.5 font-mono text-xs"
              />
            </label>
            <label className="col-span-2 text-muted">
              Description, shown when a document fails
              <Input
                value={rule.description}
                onChange={(event) => set({ description: event.target.value })}
                className="mt-0.5 h-7 text-xs"
              />
            </label>
          </div>
        </div>
      )}
    </li>
  );
}

// The rules a collection checks documents against, written field by field or as text.
export function ValidationView({
  connectionId,
  database,
  collection,
  active,
  locked,
  production,
}: ValidationViewProps) {
  const [confirm, confirmDialog] = useConfirm();
  const [loaded, setLoaded] = useState(false);
  const [rules, setRules] = useState<FieldRule[]>([]);
  // Non-null while the rules are edited as text.
  const [text, setText] = useState<string | null>(null);
  const [level, setLevel] = useState("strict");
  const [action, setAction] = useState("error");
  const [fields, setFields] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [check, setCheck] = useState<Check>({ status: "idle" });
  const [busy, setBusy] = useState(false);

  const load = () => {
    setError(null);
    mongoApiService
      .getValidation(connectionId, database, collection)
      .then((validation) => {
        const read = fromValidator(validation.validator);
        if (read) {
          setRules(read);
          setText(null);
        } else {
          // Rules written in ways the editor can't show stay text.
          setText(formatShell(validation.validator ?? {}));
        }
        setLevel(validation.level);
        setAction(validation.action);
        setLoaded(true);
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to read the validation rules")));
  };

  useEffect(() => {
    if (active && !loaded) load();
  }, [active, loaded]);

  // The validator as it would be applied, or a reason it can't be.
  const current = (): { ok: true; json: string; empty: boolean } | { ok: false; error: string } => {
    if (text !== null) {
      if (!text.trim()) return { ok: true, json: "", empty: true };
      try {
        const value = parseShell(text);
        return { ok: true, json: JSON.stringify(value), empty: false };
      } catch (cause) {
        return { ok: false, error: cause instanceof ShellSyntaxError ? cause.message : String(cause) };
      }
    }
    const problem = rulesProblem(rules);
    if (problem) return { ok: false, error: problem };
    return rules.length === 0
      ? { ok: true, json: "", empty: true }
      : { ok: true, json: JSON.stringify(toValidator(rules)), empty: false };
  };
  const validator = current();

  const editAsText = () => {
    if (!validator.ok) {
      setError(validator.error);
      return;
    }
    setText(validator.empty ? "" : formatShell(JSON.parse(validator.json) as EJson));
    setError(null);
  };

  const editAsRules = () => {
    if (!validator.ok) {
      setError(validator.error);
      return;
    }
    const read = fromValidator(validator.empty ? null : (JSON.parse(validator.json) as EJson));
    if (!read) {
      setError("These rules say more than the editor shows field by field: keep editing them as text");
      return;
    }
    setRules(read);
    setText(null);
    setError(null);
  };

  const suggest = async () => {
    setBusy(true);
    setError(null);
    try {
      const schema = await mongoApiService.analyzeSchema(connectionId, database, collection, "", 1000);
      setFields(schema.fields.map((field) => field.path).filter((path) => path !== "_id"));
      const suggested = suggestRules(schema);
      if (suggested.length === 0) {
        setNotice("The collection has no documents to learn rules from.");
      } else if (
        rules.length === 0 ||
        (await confirm({
          title: "Replace the rules?",
          description: `${suggested.length} rules from the documents take the place of the ${rules.length} written here.`,
          confirmLabel: "Replace",
        }))
      ) {
        setRules(suggested);
        setText(null);
        setNotice("Rules proposed from a sample of the documents: check them before applying.");
      }
    } catch (cause) {
      setError(errorMessage(cause, "Failed to read the documents"));
    } finally {
      setBusy(false);
    }
  };

  const runCheck = async () => {
    if (!validator.ok || validator.empty) return;
    setCheck({ status: "checking" });
    try {
      const result = await mongoApiService.checkValidation(connectionId, database, collection, validator.json);
      setCheck({ status: "done", ...result });
    } catch (cause) {
      setCheck({ status: "idle" });
      setError(errorMessage(cause, "Failed to check the documents"));
    }
  };

  const apply = async () => {
    if (!validator.ok) return;
    const approved = await confirm({
      title: validator.empty ? "Remove the validation rules?" : "Apply these validation rules?",
      description: validator.empty
        ? `${collection} will accept any document.`
        : `${production ? "This is a production connection. " : ""}${
            level === "off"
              ? "Validation stays off: the rules are kept but not checked."
              : `${action === "error" ? "Writes that break them are refused" : "Writes that break them are logged"} for ${
                  level === "strict" ? "every insert and update" : "documents that already pass"
                }. Documents already stored are not changed.`
          }`,
      confirmLabel: validator.empty ? "Remove" : "Apply",
    });
    if (!approved) return;

    setBusy(true);
    try {
      await mongoApiService.setValidation(connectionId, database, collection, validator.json, level, action);
      setNotice(validator.empty ? "The rules were removed." : "The rules apply now.");
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, "Failed to change the validation rules"));
    } finally {
      setBusy(false);
    }
  };

  if (!loaded) {
    return (
      <div className="p-4 text-xs text-muted">
        {error ? <p className="text-danger">{error}</p> : <LoaderCircle className="size-4 animate-spin" />}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-panel px-3 py-1.5">
        <label className="flex items-center gap-1.5 text-muted">
          Check
          <select
            className="h-7 rounded-md border bg-app px-1.5 text-xs text-fg"
            value={level}
            onChange={(event) => setLevel(event.target.value)}
          >
            {LEVELS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-muted">
          When a document fails
          <select
            className="h-7 rounded-md border bg-app px-1.5 text-xs text-fg"
            value={action}
            onChange={(event) => setAction(event.target.value)}
          >
            {ACTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <span className="flex-1" />
        <Button variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={() => void suggest()}>
          <Sparkles className="size-3.5" />
          Suggest from the documents
        </Button>
        <Button variant="ghost" className="h-7 px-2 text-xs" onClick={text === null ? editAsText : editAsRules}>
          {text === null ? "Edit as text" : "Edit field by field"}
        </Button>
        <Button
          className="h-7 text-xs"
          disabled={!validator.ok || validator.empty || check.status === "checking"}
          title="Count the documents already stored that these rules would refuse"
          onClick={() => void runCheck()}
        >
          {check.status === "checking" && <LoaderCircle className="size-3.5 animate-spin" />}
          Check the documents
        </Button>
        <Button
          variant="primary"
          className="h-7 text-xs"
          disabled={!validator.ok || busy || locked}
          title={locked ? "Writes are locked on this production connection" : undefined}
          onClick={() => void apply()}
        >
          {validator.ok && validator.empty ? "Remove the rules" : "Apply"}
        </Button>
      </div>

      {(error || !validator.ok) && (
        <p className="shrink-0 border-b px-3 py-1.5 break-words text-danger">
          {error ?? (!validator.ok && validator.error)}
        </p>
      )}
      {notice && !error && <p className="shrink-0 border-b px-3 py-1.5 text-muted">{notice}</p>}
      {check.status === "done" && (
        <p
          className={cn(
            "flex shrink-0 items-center gap-1.5 border-b px-3 py-1.5",
            check.failing > 0 ? "text-warning" : "text-muted",
          )}
        >
          {check.failing > 0 ? (
            <TriangleAlert className="size-3.5 shrink-0" />
          ) : (
            <CircleCheck className="size-3.5 shrink-0" />
          )}
          {check.failing > 0
            ? `${check.failing.toLocaleString(LOCALE)} of ${check.total.toLocaleString(LOCALE)} documents in the collection would fail these rules, e.g. _id ${check.examples
                .map((id) => formatShell(id))
                .join(", ")}`
            : `All ${check.total.toLocaleString(LOCALE)} documents in the collection pass these rules.`}
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-auto p-3">
        {text !== null ? (
          <Textarea
            aria-label="Validator"
            value={text}
            spellCheck={false}
            onChange={(event) => {
              setText(event.target.value);
              setCheck({ status: "idle" });
            }}
            placeholder='{ $jsonSchema: { required: ["email"], properties: { email: { bsonType: "string" } } } }'
            className="h-full min-h-60 w-full font-mono text-xs"
          />
        ) : (
          <>
            {rules.length === 0 && (
              <p className="mb-2 text-muted">
                No rules: any document is accepted. Add a rule for a field, or suggest rules from the documents.
              </p>
            )}
            <ul className="space-y-1.5">
              {rules.map((rule) => (
                <RuleRow
                  key={rule.id}
                  rule={rule}
                  fields={fields}
                  onChange={(next) => {
                    setRules(rules.map((other) => (other.id === rule.id ? next : other)));
                    setCheck({ status: "idle" });
                  }}
                  onRemove={() => setRules(rules.filter((other) => other.id !== rule.id))}
                />
              ))}
            </ul>
            <Button variant="ghost" className="mt-2 h-7 px-2 text-xs" onClick={() => setRules([...rules, newRule()])}>
              <Plus className="size-3.5" />
              Add a rule
            </Button>
          </>
        )}
      </div>
      {confirmDialog}
    </div>
  );
}
