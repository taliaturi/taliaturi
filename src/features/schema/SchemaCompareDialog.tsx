import { ArrowLeftRight, CircleAlert, CircleCheck, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { connectionName, useWorkspace } from "../../app/workspace";
import { Button } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { Label } from "../../components/ui/field";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { mongoApiService, type CollectionDiff, type DatabaseRef } from "../../services/mongoApiService";
import { changeOptions, describeIndex, differs, optionText, summarize, type ChangeOption } from "./schemaDiff";

const selectClass =
  "h-8 min-w-0 rounded-md border bg-app px-2 text-[13px] text-fg focus-visible:border-accent focus-visible:outline-none";

type Loaded<T> =
  { status: "idle" } | { status: "loading" } | { status: "error"; message: string } | { status: "ready"; value: T };

interface SchemaCompareDialogProps {
  connectionId: string;
  database: string;
  onChanged: (target: DatabaseRef) => void;
  onClose: () => void;
}

const STATUS_TEXT = {
  same: "same",
  renamed: "same, other name",
  missing: "missing",
  extra: "only in the target",
  different: "different",
} as const;

// Compares the collections, indexes and options of two databases, e.g. development and production,
// and makes one like the other in what the user chooses.
export function SchemaCompareDialog({ connectionId, database, onChanged, onClose }: SchemaCompareDialogProps) {
  const workspace = useWorkspace();
  const [confirm, confirmDialog] = useConfirm();
  const here: DatabaseRef = { connectionId, database };
  const [other, setOther] = useState<DatabaseRef>({ connectionId: "", database: "" });
  const [databases, setDatabases] = useState<Loaded<string[]>>({ status: "idle" });
  // True when this database is the reference and the other one changes.
  const [hereIsReference, setHereIsReference] = useState(true);
  const [diffs, setDiffs] = useState<Loaded<CollectionDiff[]>>({ status: "idle" });
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [showSame, setShowSame] = useState(false);
  const [applying, setApplying] = useState(false);
  const [results, setResults] = useState<{ ok: boolean; message: string }[] | null>(null);

  const source = hereIsReference ? here : other;
  const target = hereIsReference ? other : here;
  const nameOf = (ref: DatabaseRef) => `${ref.database} on ${connectionName(workspace, ref.connectionId)}`;

  useEffect(() => {
    if (!other.connectionId) return;

    let cancelled = false;
    setDatabases({ status: "loading" });

    void (async () => {
      try {
        const connected = (await workspace?.ensureConnected(other.connectionId)) ?? true;
        if (!connected) throw new Error("Failed to connect");
        const names = (await mongoApiService.getDatabases(other.connectionId)).map((info) => info.name);
        if (!cancelled) setDatabases({ status: "ready", value: names });
      } catch (cause) {
        if (!cancelled) setDatabases({ status: "error", message: errorMessage(cause, "Failed to list the databases") });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [other.connectionId, workspace]);

  const compare = async () => {
    setDiffs({ status: "loading" });
    setResults(null);

    try {
      const value = await mongoApiService.compareSchemas(source, target);
      setDiffs({ status: "ready", value });
      setChosen(
        new Set(
          changeOptions(value)
            .filter((option) => option.chosen)
            .map((option) => option.id),
        ),
      );
    } catch (cause) {
      setDiffs({ status: "error", message: errorMessage(cause, "Failed to compare the databases") });
    }
  };

  const ready =
    other.connectionId !== "" &&
    other.database !== "" &&
    !(other.connectionId === connectionId && other.database === database);
  const options = diffs.status === "ready" ? changeOptions(diffs.value) : [];
  const selected = options.filter((option) => chosen.has(option.id));
  const targetIsProduction =
    workspace?.connections.find((connection) => connection.id === target.connectionId)?.environment === "production";

  const apply = async () => {
    const destructive = selected.filter((option) => option.destructive).length;
    if (targetIsProduction || destructive > 0) {
      const approved = await confirm({
        title: targetIsProduction ? "Change a production database?" : "Rebuild or drop indexes?",
        description: `${selected.length} ${selected.length === 1 ? "change" : "changes"} to ${nameOf(target)}${
          destructive > 0 ? `, ${destructive} of them rebuilding or dropping indexes` : ""
        }.`,
        confirmLabel: "Apply",
      });
      if (!approved) return;
    }

    setApplying(true);
    try {
      setResults(
        await mongoApiService.applySchemaChanges(
          source,
          target,
          selected.map((option) => option.change),
        ),
      );
      onChanged(target);
      const value = await mongoApiService.compareSchemas(source, target);
      setDiffs({ status: "ready", value });
      setChosen(
        new Set(
          changeOptions(value)
            .filter((option) => option.chosen)
            .map((option) => option.id),
        ),
      );
    } catch (cause) {
      setResults([{ ok: false, message: errorMessage(cause, "Failed to apply the changes") }]);
    } finally {
      setApplying(false);
    }
  };

  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (!next.delete(id)) next.add(id);
    setChosen(next);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      wide="full"
      title={`Compare ${database} with another database`}
      description="Collections, indexes and collection options; documents are not compared. Changes go to one side only, after you choose them."
    >
      <div data-fill className="max-h-[75vh] space-y-4 overflow-y-auto px-5 py-4 text-xs">
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="schema-connection">Connection</Label>
            <select
              id="schema-connection"
              className={selectClass}
              value={other.connectionId}
              onChange={(event) => {
                setOther({ connectionId: event.target.value, database: "" });
                setDiffs({ status: "idle" });
              }}
            >
              <option value="">Choose…</option>
              {workspace?.connections.map((connection) => (
                <option key={connection.id} value={connection.id}>
                  {connection.name}
                  {connection.environment === "production" ? " (production)" : ""}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="schema-database">Database</Label>
            <select
              id="schema-database"
              className={cn(selectClass, "w-52")}
              value={other.database}
              disabled={databases.status !== "ready"}
              onChange={(event) => {
                setOther({ ...other, database: event.target.value });
                setDiffs({ status: "idle" });
              }}
            >
              <option value="">{databases.status === "loading" ? "Connecting…" : "Choose…"}</option>
              {databases.status === "ready" &&
                databases.value
                  .filter((name) => !(other.connectionId === connectionId && name === database))
                  .map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
            </select>
          </div>
          <Button
            variant="primary"
            className="h-8"
            disabled={!ready || diffs.status === "loading"}
            onClick={() => void compare()}
          >
            Compare
          </Button>
        </div>
        {databases.status === "error" && <p className="text-danger">{databases.message}</p>}

        {ready && (
          <div className="flex items-center gap-2 rounded-md border px-3 py-2">
            <span className="min-w-0 flex-1">
              Reference <span className="font-medium">{nameOf(source)}</span>
              <span className="mx-2 text-subtle">→</span>
              changes go to <span className="font-medium">{nameOf(target)}</span>
              {targetIsProduction && <span className="ml-2 text-danger">production</span>}
            </span>
            <Button
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setHereIsReference(!hereIsReference);
                setDiffs({ status: "idle" });
              }}
            >
              <ArrowLeftRight className="size-3.5" />
              Swap
            </Button>
          </div>
        )}

        {diffs.status === "loading" && (
          <p className="flex items-center gap-1.5 text-muted" role="status">
            <LoaderCircle className="size-3.5 animate-spin" />
            Reading both databases…
          </p>
        )}
        {diffs.status === "error" && <p className="break-words text-danger">{diffs.message}</p>}
        {diffs.status === "ready" && (
          <Comparison
            diffs={diffs.value}
            options={options}
            chosen={chosen}
            showSame={showSame}
            onShowSame={setShowSame}
            onToggle={toggle}
          />
        )}

        {results && (
          <ul className="space-y-0.5" role="status">
            {results.map((result, index) => (
              <li key={index} className={cn("flex items-start gap-1.5", !result.ok && "text-danger")}>
                {result.ok ? (
                  <CircleCheck className="mt-px size-3.5 shrink-0 text-accent" />
                ) : (
                  <CircleAlert className="mt-px size-3.5 shrink-0" />
                )}
                <span className="break-words">{result.message}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
        <Button variant="ghost" data-close onClick={onClose}>
          Close
        </Button>
        {diffs.status === "ready" && options.length > 0 && (
          <Button variant="primary" disabled={selected.length === 0 || applying} onClick={() => void apply()}>
            {applying && <LoaderCircle className="size-3.5 animate-spin" />}
            Apply {selected.length} {selected.length === 1 ? "change" : "changes"} to {target.database}
          </Button>
        )}
      </div>
      {confirmDialog}
    </Dialog>
  );
}

interface ComparisonProps {
  diffs: CollectionDiff[];
  options: ChangeOption[];
  chosen: Set<string>;
  showSame: boolean;
  onShowSame: (show: boolean) => void;
  onToggle: (id: string) => void;
}

function Comparison({ diffs, options, chosen, showSame, onShowSame, onToggle }: ComparisonProps) {
  const summary = summarize(diffs);
  const shown = showSame ? diffs : diffs.filter(differs);
  const optionFor = (collection: string, match: (option: ChangeOption) => boolean) =>
    options.find((option) => option.change.collection === collection && match(option));

  const choice = (option: ChangeOption | undefined) =>
    option && (
      <label className={cn("flex shrink-0 cursor-pointer items-center gap-1.5", option.destructive && "text-warning")}>
        <input
          type="checkbox"
          checked={chosen.has(option.id)}
          onChange={() => onToggle(option.id)}
          className="accent-[var(--accent)]"
        />
        {option.change.kind === "createCollection"
          ? "Create"
          : option.change.kind === "createIndex"
            ? "Create"
            : option.change.kind === "replaceIndex"
              ? "Rebuild"
              : option.change.kind === "dropIndex"
                ? "Drop"
                : "Change"}
      </label>
    );

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <p className="flex-1 text-muted">
          {summary.onlySource} only in the reference, {summary.onlyTarget} only in the target, {summary.different}{" "}
          different, {summary.same} the same.
        </p>
        <label className="flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={showSame}
            onChange={(event) => onShowSame(event.target.checked)}
            className="accent-[var(--accent)]"
          />
          Show the same too
        </label>
      </div>

      {shown.length === 0 && (
        <p className="flex items-center gap-1.5">
          <CircleCheck className="size-4 text-accent" />
          The two databases have the same collections, indexes and options.
        </p>
      )}

      {shown.map((diff) => (
        <section key={diff.name} className="rounded-md border">
          <header className="flex items-center gap-2 border-b bg-panel px-3 py-1.5">
            <span className="font-mono font-medium">{diff.name}</span>
            {(diff.sourceType === "view" || diff.targetType === "view") && <span className="text-subtle">view</span>}
            <span
              className={cn(
                "text-muted",
                diff.presence === "sourceOnly" && "text-warning",
                diff.presence === "targetOnly" && "text-subtle",
              )}
            >
              {diff.presence === "sourceOnly"
                ? `missing in the target${
                    diff.indexes.length > 0
                      ? `, with ${diff.indexes.length === 1 ? "1 index" : `${diff.indexes.length} indexes`}`
                      : ""
                  }`
                : diff.presence === "targetOnly"
                  ? "only in the target, left as it is"
                  : diff.sourceType !== diff.targetType
                    ? `a ${diff.sourceType} in the reference, a ${diff.targetType} in the target`
                    : differs(diff)
                      ? "different"
                      : "the same"}
            </span>
            <span className="flex-1" />
            {choice(optionFor(diff.name, (option) => option.change.kind === "createCollection"))}
          </header>

          {diff.options.length > 0 && (
            <div className="space-y-1 px-3 py-2">
              <div className="flex items-center gap-2">
                <span className="flex-1 text-muted">Options</span>
                {choice(optionFor(diff.name, (option) => option.change.kind === "updateOptions"))}
              </div>
              <table className="w-full table-fixed">
                <tbody>
                  {diff.options.map((option) => (
                    <tr key={option.key} className="align-top">
                      <td className="w-48 py-0.5 font-mono">{option.key}</td>
                      <td className="truncate py-0.5 font-mono" title={optionText(option.source)}>
                        {optionText(option.source)}
                      </td>
                      <td className="truncate py-0.5 font-mono text-muted" title={optionText(option.target)}>
                        {optionText(option.target)}
                      </td>
                      <td className="w-56 py-0.5 text-subtle">
                        {!option.changeable && "can't change once the collection exists"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {diff.indexes.filter((index) => showSame || (index.status !== "same" && index.status !== "renamed")).length >
            0 &&
            diff.presence === "both" && (
              <ul className="divide-y border-t">
                {diff.indexes
                  .filter((index) => showSame || (index.status !== "same" && index.status !== "renamed"))
                  .map((index) => (
                    <li key={`${index.name}:${index.status}`} className="flex items-center gap-3 px-3 py-1">
                      <span className="w-40 shrink-0 truncate font-mono">{index.name}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-muted">
                        {describeIndex(index.source ?? index.target)}
                        {index.status === "different" && (
                          <span className="font-sans text-subtle"> · target: {describeIndex(index.target)}</span>
                        )}
                        {index.targetName && <span className="font-sans text-subtle"> · named {index.targetName}</span>}
                      </span>
                      <span
                        className={cn(
                          "w-32 shrink-0 text-right",
                          index.status === "missing" || index.status === "different" ? "text-warning" : "text-muted",
                        )}
                      >
                        {STATUS_TEXT[index.status]}
                      </span>
                      <span className="w-20 shrink-0">
                        {choice(
                          optionFor(
                            diff.name,
                            (option) => "index" in option.change && option.change.index === index.name,
                          ),
                        )}
                      </span>
                    </li>
                  ))}
              </ul>
            )}
        </section>
      ))}
    </div>
  );
}
