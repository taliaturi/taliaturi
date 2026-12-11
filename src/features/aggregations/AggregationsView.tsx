import {
  ArrowDown,
  List,
  Table2,
  ArrowUp,
  Bookmark,
  CircleAlert,
  Code,
  Copy,
  FileCode,
  LoaderCircle,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Input } from "../../components/ui/field";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover";
import { cn } from "../../lib/cn";
import { errorMessage, LOCALE } from "../../lib/format";
import { formatShell } from "../../lib/shellSyntax";
import { readStored, writeStored } from "../../lib/storage";
import { CodeEditor } from "../../components/ui/code-editor";
import { ReadOnlyDocuments } from "../documents/ReadOnlyDocuments";
import { CodeDialog } from "../codegen/CodeDialog";
import { makeEntry, rememberQuery } from "../queryHistory/queryHistory";
import { mongoApiService, type AggregateResult, type EJson } from "../../services/mongoApiService";
import {
  describeStage,
  isWriting,
  newStage,
  parseSavedPipelines,
  pipelineText,
  pipelineUpTo,
  savePipeline,
  STAGES,
  stagesFromText,
  stageValue,
  type SavedPipeline,
  type StageDraft,
} from "./pipeline";
import { useUnsavedWork } from "../../app/unsaved";

const SAMPLE = 1000;
const PREVIEW_LIMIT = 20;
const PREVIEW_DELAY_MS = 500;
const selectClass =
  "h-7 rounded-md border bg-app px-1.5 font-mono text-xs text-fg focus-visible:border-accent focus-visible:outline-none";

type Loaded<T> =
  { status: "idle" } | { status: "loading" } | { status: "error"; message: string } | { status: "ready"; value: T };

interface AggregationsViewProps {
  connectionId: string;
  database: string;
  collection: string;
  // A production connection whose writes are locked: pipelines that write can't run.
  locked: boolean;
  production: boolean;
  // A pipeline to put back, from the query history.
  request?: { text: string; nonce: number };
}

const plural = (count: number, noun: string) => `${count.toLocaleString(LOCALE)} ${noun}${count === 1 ? "" : "s"}`;

// How the results of the whole pipeline are shown, remembered on this computer.
const RESULTS_VIEW_KEY = "taliaturi.pipelineResultsView";

// What a stage passes on, read again a moment after the pipeline up to it changes.
function StagePreview({
  target,
  stages,
  index,
  sample,
}: {
  target: { connectionId: string; database: string; collection: string };
  stages: StageDraft[];
  index: number;
  sample: boolean;
}) {
  const draft = stages[index];
  const { stages: pipeline, error } = pipelineUpTo(stages, index);
  const key = JSON.stringify(pipeline);
  const writing = isWriting(draft.operator) && draft.enabled;
  const [loaded, setLoaded] = useState<Loaded<AggregateResult>>({ status: "idle" });

  useEffect(() => {
    if (error || writing) return;

    let cancelled = false;
    setLoaded({ status: "loading" });
    const timer = window.setTimeout(() => {
      mongoApiService
        .aggregatePreview(
          target.connectionId,
          target.database,
          target.collection,
          key,
          sample ? SAMPLE : null,
          PREVIEW_LIMIT,
        )
        .then((value) => !cancelled && setLoaded({ status: "ready", value }))
        .catch(
          (cause) => !cancelled && setLoaded({ status: "error", message: errorMessage(cause, "The stage failed") }),
        );
    }, PREVIEW_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [target.connectionId, target.database, target.collection, key, sample, error, writing]);

  if (writing) {
    return <p className="p-2 text-muted">Not previewed: this stage writes. Run the pipeline to write.</p>;
  }
  if (error) {
    return (
      <p className="p-2 text-muted">
        {error.index === index ? "Fix this stage to see what it passes on." : `Fix stage ${error.index + 1} first.`}
      </p>
    );
  }

  return (
    <div className="flex min-h-0 flex-col">
      <p className="flex items-center gap-1.5 border-b px-2 py-1 text-muted">
        {loaded.status === "loading" && <LoaderCircle className="size-3 animate-spin" />}
        {loaded.status === "ready" &&
          (loaded.value.documents.length === 0
            ? "No documents"
            : `${loaded.value.more ? `First ${loaded.value.documents.length}` : plural(loaded.value.documents.length, "document")}${
                !draft.enabled ? ", unchanged: the stage is off" : ""
              }`)}
        {loaded.status === "ready" && <span className="text-subtle">· {loaded.value.millis} ms</span>}
        {loaded.status === "loading" && "Running…"}
      </p>
      {loaded.status === "error" && <p className="p-2 break-words text-danger">{loaded.message}</p>}
      {loaded.status === "ready" && (
        // One scroll for every document, each shown whole as in the Documents section.
        <div className="max-h-80 overflow-auto">
          <ReadOnlyDocuments documents={loaded.value.documents} view="list" />
        </div>
      )}
    </div>
  );
}

// Builds an aggregation pipeline stage by stage, with what each stage passes on, and runs it.
export function AggregationsView({
  connectionId,
  database,
  collection,
  locked,
  production,
  request,
}: AggregationsViewProps) {
  const [resultsView, setResultsView] = useState<"list" | "table">(() =>
    readStored(RESULTS_VIEW_KEY) === "list" ? "list" : "table",
  );
  const target = { connectionId, database, collection };
  const [confirm, confirmDialog] = useConfirm();
  const [stages, setStages] = useState<StageDraft[]>([{ ...newStage("$match"), body: "{}" }]);
  const [sample, setSample] = useState(true);
  const [text, setText] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [run, setRun] = useState<Loaded<AggregateResult>>({ status: "idle" });
  const [saved, setSaved] = useState<SavedPipeline[]>([]);
  const [savedError, setSavedError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [savedOpen, setSavedOpen] = useState(false);
  const [coding, setCoding] = useState(false);
  // A pipeline is unsaved once it is more than the empty one it starts with, and not one of the saved ones.
  const shape = (list: { operator: string; body: string; enabled: boolean }[]) =>
    JSON.stringify(list.map(({ operator, body, enabled }) => [operator, body.trim(), enabled]));
  const current = shape(stages);
  const unsaved =
    (text !== null && text.trim() !== pipelineText(stages).trim()) ||
    (current !== shape([{ operator: "$match", body: "{}", enabled: true }]) &&
      !saved.some((pipeline) => shape(pipeline.stages) === current));
  useUnsavedWork(unsaved ? "an unsaved pipeline" : null);

  useEffect(() => {
    mongoApiService
      .getSavedPipelines(connectionId, database, collection)
      .then((value) => setSaved(parseSavedPipelines(value)))
      .catch((cause) => setSavedError(errorMessage(cause, "Failed to read the saved pipelines")));
  }, [connectionId, database, collection]);

  // Starts empty: a view opened for a query from the history applies it as soon as it mounts.
  const applied = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!request || request.nonce === applied.current) return;
    applied.current = request.nonce;
    const read = stagesFromText(request.text);
    if (read.ok && read.stages.length > 0) {
      setStages(read.stages);
      setText(null);
    } else {
      // Shown as text, where the problem can be fixed.
      setText(request.text);
      setTextError(read.ok ? null : read.error);
    }
  }, [request]);

  const update = (id: string, changes: Partial<StageDraft>) =>
    setStages(stages.map((stage) => (stage.id === id ? { ...stage, ...changes } : stage)));

  const move = (index: number, by: -1 | 1) => {
    const next = [...stages];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    setStages(next);
  };

  const insert = (index: number) => {
    const next = [...stages];
    next.splice(index, 0, newStage(index === 0 ? "$match" : "$project"));
    setStages(next);
  };

  const whole = pipelineUpTo(stages, stages.length - 1);
  const lastEnabled = [...stages].reverse().find((stage) => stage.enabled);
  const writes = lastEnabled !== undefined && isWriting(lastEnabled.operator);
  const writingInside = stages.some(
    (stage, index) => stage.enabled && isWriting(stage.operator) && stage !== lastEnabled && index < stages.length,
  );

  const handleRun = async () => {
    if (whole.error) return;

    if (writes) {
      const value = stageValue(lastEnabled);
      const where = value.ok ? formatShell((value.stage as { [key: string]: EJson })[lastEnabled.operator]) : "";
      const approved = await confirm({
        title: production ? "Write to a production database?" : "Run a pipeline that writes?",
        description: `The pipeline ends with ${lastEnabled.operator} ${where}: it ${
          lastEnabled.operator === "$out" ? "replaces that collection with" : "merges into that collection"
        } its results. It runs on every document of ${collection}, not on a sample.`,
        confirmLabel: "Run and write",
      });
      if (!approved) return;
    }

    setRun({ status: "loading" });
    try {
      const value = await mongoApiService.aggregateRun(
        connectionId,
        database,
        collection,
        JSON.stringify(whole.stages),
      );
      setRun({ status: "ready", value });
      rememberQuery(
        makeEntry({ connectionId, database, collection }, { kind: "pipeline", text: pipelineText(stages) }),
      );
    } catch (cause) {
      setRun({ status: "error", message: errorMessage(cause, "The pipeline failed") });
    }
  };

  // The results come under every stage, often below the window: Run brings them into view.
  const results = useRef<HTMLElement>(null);
  useEffect(() => {
    if (run.status === "loading") results.current?.scrollIntoView({ block: "start" });
  }, [run.status]);

  // Read by the stages' editors, whose shortcuts are made once: Ctrl+Enter runs the pipeline.
  const runRef = useRef(handleRun);
  runRef.current = handleRun;

  const persist = (next: SavedPipeline[]) => {
    setSaved(next);
    mongoApiService
      .setSavedPipelines(connectionId, database, collection, { saved: next })
      .then(() => setSavedError(null))
      .catch((cause) => setSavedError(errorMessage(cause, "Failed to save the pipeline")));
  };

  const handleSave = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    persist(savePipeline(saved, name.trim(), stages));
    setName("");
  };

  const applyText = () => {
    if (text === null) return;
    const read = stagesFromText(text);
    if (!read.ok) {
      setTextError(read.error);
      return;
    }
    setStages(read.stages.length > 0 ? read.stages : [{ ...newStage("$match"), body: "{}" }]);
    setText(null);
    setTextError(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-panel px-3 py-1.5">
        <Popover open={savedOpen} onOpenChange={setSavedOpen}>
          <PopoverTrigger asChild>
            <Button variant="ghost" className="h-7 px-2 text-xs">
              <Bookmark className="size-3.5" />
              Saved
              {saved.length > 0 && <span className="text-subtle">{saved.length}</span>}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80 p-0 text-xs">
            <form onSubmit={handleSave} className="flex gap-2 border-b p-2">
              <Input
                aria-label="Name for this pipeline"
                value={name}
                placeholder="Name this pipeline…"
                onChange={(event) => setName(event.target.value)}
                className="h-7 min-w-0 flex-1 text-xs"
              />
              <Button type="submit" variant="primary" className="h-7 text-xs" disabled={!name.trim()}>
                {saved.some((pipeline) => pipeline.name.toLowerCase() === name.trim().toLowerCase())
                  ? "Replace"
                  : "Save"}
              </Button>
            </form>
            {savedError && <p className="px-3 py-2 break-words text-danger">{savedError}</p>}
            {saved.length === 0 ? (
              <p className="px-3 py-2 text-muted">No pipelines are saved for {collection}.</p>
            ) : (
              <ul className="max-h-72 overflow-auto py-1">
                {saved.map((pipeline) => (
                  <li key={pipeline.id} className="group flex items-center gap-1 px-1">
                    <button
                      type="button"
                      className="min-w-0 flex-1 rounded px-2 py-1 text-left hover:bg-hover"
                      onClick={() => {
                        setStages(pipeline.stages.map((stage) => ({ ...stage, id: crypto.randomUUID() })));
                        setRun({ status: "idle" });
                        setSavedOpen(false);
                      }}
                    >
                      <span className="block truncate">{pipeline.name}</span>
                      <span className="block truncate font-mono text-xs text-subtle">
                        {pipeline.stages.map((stage) => stage.operator).join(" → ")}
                      </span>
                    </button>
                    <IconButton
                      label={`Delete ${pipeline.name}`}
                      className="opacity-0 group-hover:opacity-100"
                      onClick={() => persist(saved.filter((other) => other.id !== pipeline.id))}
                    >
                      <Trash2 />
                    </IconButton>
                  </li>
                ))}
              </ul>
            )}
          </PopoverContent>
        </Popover>
        <Button
          variant="ghost"
          className="h-7 px-2 text-xs"
          aria-pressed={text !== null}
          onClick={() => {
            setText(text === null ? pipelineText(stages) : null);
            setTextError(null);
          }}
        >
          <FileCode className="size-3.5" />
          {text === null ? "Edit as text" : "Back to stages"}
        </Button>
        <Button
          variant="ghost"
          className="h-7 px-2 text-xs"
          title="Copy the pipeline, in the syntax of the shell"
          onClick={() => void navigator.clipboard.writeText(pipelineText(stages)).catch(() => undefined)}
        >
          <Copy className="size-3.5" />
          Copy
        </Button>
        <Button
          variant="ghost"
          className="h-7 px-2 text-xs"
          disabled={whole.error !== null}
          title="The pipeline as code for the Node.js, Python, Java or C# driver"
          onClick={() => setCoding(true)}
        >
          <Code className="size-3.5" />
          Code…
        </Button>
        <span className="flex-1" />
        <label className="flex cursor-pointer items-center gap-1.5 text-muted">
          <input
            type="checkbox"
            checked={sample}
            onChange={(event) => setSample(event.target.checked)}
            className="accent-[var(--accent)]"
          />
          Preview on the first {SAMPLE.toLocaleString(LOCALE)} documents
        </label>
        <Button
          variant="primary"
          className="h-7 text-xs"
          disabled={
            whole.error !== null || run.status === "loading" || (writes && locked) || writingInside || text !== null
          }
          title={
            writes && locked
              ? "Writes are locked on this production connection"
              : writingInside
                ? "$out and $merge can only be the last stage"
                : "Run the pipeline on every document"
          }
          onClick={() => void handleRun()}
        >
          {run.status === "loading" ? (
            <LoaderCircle className="size-3.5 animate-spin" />
          ) : (
            <Play className="size-3.5" />
          )}
          Run
        </Button>
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-auto p-3">
        {text !== null ? (
          <div className="space-y-2">
            <p className="text-muted">
              The whole pipeline, in the syntax of the shell. Paste one from the documentation or from code, then apply
              it.
            </p>
            <CodeEditor
              ariaLabel="Pipeline as text"
              value={text}
              onChange={setText}
              language="javascript"
              minLines={8}
              maxLines={30}
              className="overflow-hidden rounded-md border"
            />
            {textError && <p className="break-words text-danger">{textError}</p>}
            <Button variant="primary" className="h-7 text-xs" onClick={applyText}>
              Apply
            </Button>
          </div>
        ) : (
          <>
            <p className="text-muted">
              Each stage receives what the stage before it passes on. Previews show the first {PREVIEW_LIMIT} documents
              {sample ? `, working on the first ${SAMPLE.toLocaleString(LOCALE)} documents of ${collection}` : ""}.
            </p>
            {stages.map((stage, index) => {
              const value = stageValue(stage);
              return (
                <div key={stage.id}>
                  <section
                    className={cn("grid grid-cols-1 rounded-md border lg:grid-cols-2", !stage.enabled && "opacity-60")}
                  >
                    <div className="min-w-0 space-y-1.5 border-b p-2 lg:border-r lg:border-b-0">
                      <div className="flex items-center gap-1.5">
                        <span className="w-5 text-right text-subtle tabular-nums">{index + 1}</span>
                        <select
                          aria-label={`Stage ${index + 1}`}
                          className={selectClass}
                          value={stage.operator}
                          onChange={(event) => {
                            const operator = event.target.value;
                            const template = STAGES.find((entry) => entry.operator === operator)?.template;
                            // An untouched body follows the stage; one the user wrote stays.
                            const untouched =
                              STAGES.some((entry) => entry.template === stage.body) || stage.body === "{}";
                            update(stage.id, { operator, body: untouched && template ? template : stage.body });
                          }}
                        >
                          {!STAGES.some((entry) => entry.operator === stage.operator) && (
                            <option value={stage.operator}>{stage.operator}</option>
                          )}
                          {STAGES.map((entry) => (
                            <option key={entry.operator} value={entry.operator}>
                              {entry.operator}
                            </option>
                          ))}
                        </select>
                        <span className="min-w-0 flex-1 truncate text-subtle">{describeStage(stage.operator)}</span>
                        <label
                          className="flex cursor-pointer items-center gap-1 text-muted"
                          title="Turn the stage on or off"
                        >
                          <input
                            type="checkbox"
                            checked={stage.enabled}
                            onChange={(event) => update(stage.id, { enabled: event.target.checked })}
                            className="accent-[var(--accent)]"
                          />
                          On
                        </label>
                        <IconButton label="Move up" disabled={index === 0} onClick={() => move(index, -1)}>
                          <ArrowUp />
                        </IconButton>
                        <IconButton
                          label="Move down"
                          disabled={index === stages.length - 1}
                          onClick={() => move(index, 1)}
                        >
                          <ArrowDown />
                        </IconButton>
                        <IconButton
                          label="Delete stage"
                          disabled={stages.length === 1}
                          onClick={() => setStages(stages.filter((other) => other.id !== stage.id))}
                        >
                          <Trash2 />
                        </IconButton>
                      </div>
                      <CodeEditor
                        ariaLabel={`Stage ${index + 1} body`}
                        value={stage.body}
                        onChange={(body) => update(stage.id, { body })}
                        language="javascript"
                        keys={[{ key: "Mod-Enter", run: () => void runRef.current() }]}
                        minLines={3}
                        maxLines={16}
                        className="overflow-hidden rounded-md border"
                      />
                      {!value.ok && (
                        <p className="flex items-start gap-1.5 break-words text-danger">
                          <CircleAlert className="mt-px size-3.5 shrink-0" />
                          {value.error}
                        </p>
                      )}
                    </div>
                    <StagePreview target={target} stages={stages} index={index} sample={sample} />
                  </section>
                  <button
                    type="button"
                    className="mx-auto my-1 flex items-center gap-1 rounded px-2 py-0.5 text-muted hover:bg-hover hover:text-fg"
                    onClick={() => insert(index + 1)}
                  >
                    <Plus className="size-3.5" />
                    Add stage
                  </button>
                </div>
              );
            })}
          </>
        )}

        {run.status !== "idle" && (
          <section ref={results} className="scroll-mt-2 rounded-md border">
            <h3 className="flex items-center gap-2 border-b bg-panel px-3 py-1.5 font-medium">
              <span className="flex-1">
                Results of the whole pipeline
                {run.status === "ready" && (
                  <span className="ml-2 font-normal text-muted">
                    {run.value.writtenTo
                      ? `written to ${run.value.writtenTo}`
                      : run.value.more
                        ? `the first ${run.value.documents.length.toLocaleString(LOCALE)}`
                        : plural(run.value.documents.length, "document")}{" "}
                    · {run.value.millis} ms
                  </span>
                )}
              </span>
              {run.status === "ready" && !run.value.writtenTo && run.value.documents.length > 0 && (
                <div className="flex shrink-0 rounded border font-normal">
                  {(["list", "table"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      title={mode === "list" ? "List view" : "Table view"}
                      aria-label={mode === "list" ? "List view" : "Table view"}
                      aria-pressed={resultsView === mode}
                      onClick={() => {
                        setResultsView(mode);
                        writeStored(RESULTS_VIEW_KEY, mode);
                      }}
                      className={cn(
                        "flex size-6 items-center justify-center [&_svg]:size-3.5",
                        resultsView === mode ? "bg-selected text-fg" : "text-muted hover:bg-hover hover:text-fg",
                      )}
                    >
                      {mode === "list" ? <List /> : <Table2 />}
                    </button>
                  ))}
                </div>
              )}
            </h3>
            {run.status === "loading" && (
              <p className="flex items-center gap-1.5 p-3 text-muted">
                <LoaderCircle className="size-3.5 animate-spin" />
                Running on every document of {collection}…
              </p>
            )}
            {run.status === "error" && <p className="p-3 break-words text-danger">{run.message}</p>}
            {run.status === "ready" &&
              (run.value.writtenTo ? (
                <p className="p-3">The results were written to {run.value.writtenTo}.</p>
              ) : (
                // As long as the results are: the page scrolls, not a box within it.
                <ReadOnlyDocuments documents={run.value.documents} view={resultsView} />
              ))}
          </section>
        )}
      </div>
      {coding && (
        <CodeDialog
          query={{ kind: "aggregate", database, collection, pipeline: whole.stages }}
          onClose={() => setCoding(false)}
        />
      )}
      {confirmDialog}
    </div>
  );
}
