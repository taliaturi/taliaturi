import {
  ArrowRightLeft,
  CircleAlert,
  CircleCheck,
  Code,
  Copy,
  History,
  LoaderCircle,
  Play,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { CodeEditor, type CodeEditorHandle } from "../../components/ui/code-editor";
import { useConfirm } from "../../components/ui/confirm";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover";
import { cn } from "../../lib/cn";
import { announceChange } from "../../lib/collectionEvents";
import { errorMessage } from "../../lib/format";
import { formatShell, parseStatement, ShellSyntaxError, type ShellStatement } from "../../lib/shellSyntax";
import { CodeDialog } from "../codegen/CodeDialog";
import { makeEntry, rememberQuery } from "../queryHistory/queryHistory";
import { queryOfStatement, type CodeQuery } from "../codegen/codegen";
import { readStored, writeStored } from "../../lib/storage";
import { mongoApiService, type ShellResult } from "../../services/mongoApiService";
import { mergeSchema } from "../documents/filter";
import { splitSql, sqlCollection, sqlCompletions, sqlErrorMessage, translateSql } from "../sql/sql";
import { completions, isWrite, remember, spanAt, splitStatements } from "./shell";
import { DryRunDialog, type PlannedWrite } from "./DryRunDialog";
import { previewWrites } from "./dryRun";
import { useUnsavedWork } from "../../app/unsaved";

type Language = "mongosh" | "sql";

const FIELD_SAMPLE = 100;
const SHOWN_COMPLETIONS = 30;
const HISTORY_SIZE = 100;

interface ShellViewProps {
  connectionId: string;
  // The database the shell starts on; "use" switches to another.
  database: string;
  locked: boolean;
  production: boolean;
  // A statement to put back, from the query history.
  request?: { language: Language; text: string; nonce: number };
}

interface Entry {
  id: string;
  statement: string;
  // For SQL: the statement of the shell it became.
  translation: string | null;
  // What can be turned into code for a driver: find() and aggregate().
  code: CodeQuery | null;
  language: Language;
  database: string;
  state:
    | { status: "running" }
    | { status: "translated" }
    | { status: "error"; message: string }
    | { status: "done"; result: ShellResult };
}

const STARTING_SCRIPTS: Record<Language, string> = {
  mongosh: "db.getCollectionNames()\n",
  sql: "SELECT * FROM \n",
};

const codeOf = (statement: ShellStatement | null, database: string) =>
  statement ? queryOfStatement(statement, database) : null;

const historyKey = (connectionId: string, language: Language) =>
  `taliaturi.${language === "sql" ? "sqlHistory" : "shellHistory"}:${connectionId}`;

function readHistory(connectionId: string, language: Language): string[] {
  try {
    const value: unknown = JSON.parse(readStored(historyKey(connectionId, language)) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function Result({ entry, onCode }: { entry: Entry; onCode: (query: CodeQuery) => void }) {
  const state = entry.state;

  return (
    <section className="rounded-md border">
      <header className="flex items-center gap-2 border-b bg-panel px-3 py-1">
        {state.status === "running" && <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted" />}
        {state.status === "error" && <CircleAlert className="size-3.5 shrink-0 text-danger" />}
        {state.status === "done" && <CircleCheck className="size-3.5 shrink-0 text-accent" />}
        {state.status === "translated" && <ArrowRightLeft className="size-3.5 shrink-0 text-muted" />}
        <code className="min-w-0 flex-1 truncate font-mono" title={entry.statement}>
          {entry.statement.split("\n")[0]}
          {entry.statement.includes("\n") && " …"}
        </code>
        <span className="shrink-0 text-subtle">
          {entry.database}
          {state.status === "done" && ` · ${state.result.millis} ms`}
        </span>
        {entry.code && (
          <IconButton label="Code for this query, for a driver" onClick={() => onCode(entry.code!)}>
            <Code />
          </IconButton>
        )}
      </header>
      {entry.translation !== null && (
        <div className="flex items-start gap-1 border-b bg-app py-1 pr-1 pl-3">
          <pre className="max-h-32 min-w-0 flex-1 overflow-auto font-mono text-xs leading-snug whitespace-pre-wrap break-all text-muted">
            {entry.translation}
          </pre>
          <IconButton
            label="Copy the MongoDB statement"
            onClick={() => void navigator.clipboard?.writeText(entry.translation ?? "")}
          >
            <Copy />
          </IconButton>
        </div>
      )}
      {state.status === "error" && <p className="px-3 py-2 break-words text-danger">{state.message}</p>}
      {state.status === "done" && <ResultBody result={state.result} language={entry.language} />}
    </section>
  );
}

function ResultBody({ result, language }: { result: ShellResult; language: Language }) {
  if (result.message) return <p className="px-3 py-2">{result.message}</p>;

  if (result.documents) {
    const count = result.documents.length;
    return (
      <>
        <p className="border-b px-3 py-1 text-muted">
          {count === 0
            ? "No documents"
            : result.more
              ? `The first ${count} document${count === 1 ? "" : "s"}; add ${language === "sql" ? "LIMIT" : ".limit(…)"} to see more, or narrow the filter`
              : `${count} document${count === 1 ? "" : "s"}`}
        </p>
        <ol className="max-h-96 divide-y overflow-auto">
          {result.documents.map((document, index) => (
            <li key={index}>
              <pre className="px-3 py-1.5 font-mono text-xs leading-snug whitespace-pre-wrap break-all">
                {formatShell(document)}
              </pre>
            </li>
          ))}
        </ol>
      </>
    );
  }

  return (
    <pre className="max-h-96 overflow-auto px-3 py-2 font-mono text-xs leading-snug whitespace-pre-wrap break-all">
      {formatShell(result.value)}
    </pre>
  );
}

// Statements in the syntax of mongosh, or in SQL translated into it, run one by one, with their results.
export function ShellView({ connectionId, database: initialDatabase, locked, production, request }: ShellViewProps) {
  const [confirm, confirmDialog] = useConfirm();
  // The writes about to run, shown with what they would do, and the answer awaited.
  const [planned, setPlanned] = useState<{ writes: PlannedWrite[]; answer: (run: boolean) => void } | null>(null);
  const [database, setDatabase] = useState(initialDatabase);
  const [language, setLanguage] = useState<Language>("mongosh");
  const [scripts, setScripts] = useState<Record<Language, string>>(STARTING_SCRIPTS);
  const script = scripts[language];
  // A script typed in the editor and not yet run is lost with the tab; run ones are in the history.
  useUnsavedWork(
    (Object.keys(scripts) as Language[]).some(
      (key) => scripts[key].trim() !== "" && scripts[key].trim() !== STARTING_SCRIPTS[key].trim(),
    )
      ? "a script in the shell"
      : null,
  );
  const setScript = (text: string) => setScripts((all) => ({ ...all, [language]: text }));
  const [cursor, setCursor] = useState(0);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [coding, setCoding] = useState<CodeQuery | null>(null);
  const [histories, setHistories] = useState<Record<Language, string[]>>(() => ({
    mongosh: readHistory(connectionId, "mongosh"),
    sql: readHistory(connectionId, "sql"),
  }));
  const history = histories[language];

  // A statement from the query history goes at the end of its language's script, ready to run.
  // Starts empty: a view opened for a query from the history applies it as soon as it mounts.
  const applied = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!request || request.nonce === applied.current) return;
    applied.current = request.nonce;
    let end = 0;
    setLanguage(request.language);
    setScripts((all) => {
      // The starting text is replaced rather than kept above the statement.
      const current = all[request.language];
      const before = current === STARTING_SCRIPTS[request.language] ? "" : current.trimEnd();
      const next = `${before ? `${before}${request.language === "sql" ? "\n\n" : "\n"}` : ""}${request.text}\n`;
      end = next.length - 1;
      return { ...all, [request.language]: next };
    });
    requestAnimationFrame(() => {
      editor.current?.focus();
      editor.current?.setCursor(end);
    });
  }, [request]);
  const [collections, setCollections] = useState<string[]>([]);
  const [databases, setDatabases] = useState<string[]>([]);
  const [fields, setFields] = useState<Record<string, string[]>>({});
  const [historyOpen, setHistoryOpen] = useState(false);
  const editor = useRef<CodeEditorHandle>(null);
  const running = entries.some((entry) => entry.state.status === "running");

  useEffect(() => {
    mongoApiService
      .getCollections(connectionId, database)
      .then((items) => setCollections(items.map((item) => item.name).sort()))
      .catch(() => setCollections([]));
    mongoApiService
      .getDatabases(connectionId)
      .then((items) => setDatabases(items.map((item) => item.name)))
      .catch(() => setDatabases([]));
  }, [connectionId, database]);

  const split = (text: string) => (language === "sql" ? splitSql(text) : splitStatements(text));
  const statementUnder = spanAt(split(script), cursor)?.text ?? "";

  // The collection the statement under the cursor works on, whose fields are learned from a sample.
  const before = script.slice(0, cursor);
  const current =
    language === "sql"
      ? sqlCollection(statementUnder)
      : ([...before.matchAll(/(?:^|[^\w.$])db\.([\w.]+?)\.\w+\s*\(/g)].pop()?.[1] ?? null);
  const fieldKey = current ? `${database}.${current}` : null;

  useEffect(() => {
    if (!current || !fieldKey || fieldKey in fields) return;

    setFields((known) => ({ ...known, [fieldKey]: [] }));
    mongoApiService
      .sampleDocuments(connectionId, database, current, FIELD_SAMPLE)
      .then((sample) =>
        setFields((known) => ({ ...known, [fieldKey]: mergeSchema([], sample).map((field) => field.path) })),
      )
      .catch(() => undefined);
  }, [connectionId, database, current, fieldKey, fields]);

  const fieldsOf = (collection: string) => fields[`${database}.${collection}`] ?? [];

  // What completes the word before the cursor, as the editor asks for it.
  const complete = (text: string, at: number) => {
    const suggestion =
      language === "sql"
        ? sqlCompletions(text, at, { collections, fieldsOf }, spanAt(splitSql(text), at)?.text ?? "")
        : completions(text, at, { collections, databases, fieldsOf });
    return suggestion ? { from: suggestion.from, items: suggestion.items.slice(0, SHOWN_COMPLETIONS) } : null;
  };

  const read = (text: string) => {
    try {
      if (language === "sql") {
        const { statement, text: translation } = translateSql(text);
        return { text, statement, translation, error: null };
      }
      return { text, statement: parseStatement(text), translation: null, error: null };
    } catch (error) {
      const message =
        language === "sql"
          ? sqlErrorMessage(error, text)
          : error instanceof ShellSyntaxError
            ? error.message
            : String(error);
      return { text, statement: null, translation: null, error: message };
    }
  };

  // Shows what SQL becomes, without running it.
  const translate = (texts: string[]) => {
    const added = texts.map((text): Entry => {
      const item = read(text);
      return {
        id: crypto.randomUUID(),
        statement: text,
        translation: item.translation,
        code: codeOf(item.statement, database),
        language,
        database,
        state: item.error ? { status: "error", message: item.error } : { status: "translated" },
      };
    });
    setEntries((list) => [...added.reverse(), ...list]);
  };

  const runStatements = async (texts: string[]) => {
    let current = database;
    const ranIn = language;
    const parsed = texts.map(read);

    const writing = parsed.filter((item) => item.statement && isWrite(item.statement));
    if (writing.length > 0 && !locked && previewWrites()) {
      // Each worked out on the data as it is now, on the database it would run on.
      let on = database;
      const writes: PlannedWrite[] = [];
      for (const item of parsed) {
        if (item.statement && "use" in item.statement) on = item.statement.use;
        else if (item.statement && isWrite(item.statement)) {
          try {
            const preview = await mongoApiService.previewShell(connectionId, on, item.statement);
            writes.push({ text: item.text, preview, error: null });
          } catch (cause) {
            writes.push({ text: item.text, preview: null, error: errorMessage(cause, "it failed") });
          }
        }
      }
      const approved = await new Promise<boolean>((answer) => setPlanned({ writes, answer }));
      setPlanned(null);
      if (!approved) return;
    } else if (writing.length > 0 && production && !locked) {
      const approved = await confirm({
        title: "Change production data?",
        description: `${writing.length === 1 ? "This statement changes" : `${writing.length} statements change`} data on a production connection: ${writing
          .map((item) => item.text.split("\n")[0])
          .join("; ")}`,
        confirmLabel: "Run",
      });
      if (!approved) return;
    }

    for (const item of parsed) {
      const id = crypto.randomUUID();
      // Fixed now: by the time React applies the update, a later "use" may have moved on.
      const ranOn = current;
      const add = (state: Entry["state"]) =>
        setEntries((list) => [
          {
            id,
            statement: item.text,
            translation: item.translation,
            code: codeOf(item.statement, ranOn),
            language: ranIn,
            database: ranOn,
            state,
          },
          ...list.filter((entry) => entry.id !== id),
        ]);

      if (item.statement) {
        rememberQuery(makeEntry({ connectionId, database: ranOn, collection: null }, { kind: ranIn, text: item.text }));
      }
      setHistories((all) => {
        const next = remember(all[ranIn], item.text, HISTORY_SIZE);
        writeStored(historyKey(connectionId, ranIn), JSON.stringify(next));
        return { ...all, [ranIn]: next };
      });

      if (!item.statement) {
        add({ status: "error", message: item.error ?? "This can't be read" });
        continue;
      }
      if ("use" in item.statement) {
        current = item.statement.use;
        setDatabase(current);
        add({
          status: "done",
          result: { documents: null, more: false, value: null, message: `Now on ${current}.`, millis: 0 },
        });
        continue;
      }

      add({ status: "running" });
      try {
        const result = await mongoApiService.runShell(connectionId, current, item.statement);
        add({ status: "done", result });
        // Open views of a collection that changed show it.
        if (isWrite(item.statement) && item.statement.target === "collection") {
          announceChange({ connectionId, database: current, collection: item.statement.collection }, id);
        }
      } catch (cause) {
        add({ status: "error", message: errorMessage(cause, "The statement failed") });
      }
    }
  };

  const selection = () => editor.current?.selection() ?? null;

  // The selection's statements, or the one under the cursor.
  const chosenStatements = () => {
    const chosen = selection();
    return chosen ? split(chosen).map((span) => span.text) : statementUnder ? [statementUnder] : [];
  };

  const runCurrent = () => {
    const texts = chosenStatements();
    if (texts.length > 0) void runStatements(texts);
  };

  const runAll = () => void runStatements(split(script).map((span) => span.text));
  // Read by the editor's shortcuts, which are made once.
  const runCurrentRef = useRef(runCurrent);
  runCurrentRef.current = runCurrent;
  const runAllRef = useRef(runAll);
  runAllRef.current = runAll;


  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex shrink-0 items-center gap-2 border-b bg-panel px-3 py-1.5">
        <div className="flex rounded-md border p-0.5" role="group" aria-label="Language">
          {(["mongosh", "sql"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={language === option}
              onClick={() => {
                setLanguage(option);
                setCursor(0);
              }}
              className={cn(
                "rounded px-2 py-0.5",
                language === option ? "bg-selected text-fg" : "text-muted hover:text-fg",
              )}
            >
              {option === "sql" ? "SQL" : "mongosh"}
            </button>
          ))}
        </div>
        <span className="text-muted">
          On <span className="font-mono text-fg">{database}</span>
        </span>
        <span className="flex-1" />
        <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
          <PopoverTrigger asChild>
            <Button variant="ghost" className="h-7 px-2 text-xs" disabled={history.length === 0}>
              <History className="size-3.5" />
              History
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="max-h-96 w-[32rem] overflow-auto p-1 text-xs">
            {history.map((statement) => (
              <button
                key={statement}
                type="button"
                className="block w-full truncate rounded px-2 py-1 text-left font-mono hover:bg-hover"
                title={statement}
                onClick={() => {
                  const next = `${script.trimEnd()}\n${statement}\n`;
                  setScript(next);
                  setHistoryOpen(false);
                  requestAnimationFrame(() => {
                    editor.current?.focus();
                    editor.current?.setCursor(next.length - 1);
                  });
                }}
              >
                {statement.replace(/\s+/g, " ")}
              </button>
            ))}
          </PopoverContent>
        </Popover>
        <Button
          variant="ghost"
          className="h-7 px-2 text-xs"
          disabled={entries.length === 0}
          onClick={() => setEntries([])}
        >
          <Trash2 className="size-3.5" />
          Clear results
        </Button>
        {language === "sql" && (
          <Button
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() => translate(chosenStatements())}
            title="Show the MongoDB statement of the SQL under the cursor, or of the selection, without running it"
          >
            <ArrowRightLeft className="size-3.5" />
            Translate
          </Button>
        )}
        <Button
          className="h-7 text-xs"
          disabled={running}
          onClick={runAll}
          title="Run every statement (Ctrl+Shift+Enter)"
        >
          Run all
        </Button>
        <Button
          variant="primary"
          className="h-7 text-xs"
          disabled={running}
          onClick={runCurrent}
          title="Run the statement under the cursor, or the selection (Ctrl+Enter)"
        >
          {running ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
          Run
        </Button>
      </div>

      <div className="shrink-0 border-b">
        <CodeEditor
          ref={editor}
          ariaLabel="Statements"
          value={script}
          onChange={setScript}
          onCursor={setCursor}
          language={language === "sql" ? "sql" : "javascript"}
          complete={complete}
          keys={[
            { key: "Mod-Enter", run: () => runCurrentRef.current() },
            { key: "Shift-Mod-Enter", run: () => runAllRef.current() },
          ]}
          minLines={10}
          maxLines={24}
        />
      </div>
      <p className="shrink-0 border-b px-3 py-1 text-subtle">
        {language === "sql"
          ? "SQL on collections: SELECT … FROM orders WHERE … GROUP BY … HAVING … ORDER BY … LIMIT, JOIN … ON a = b, UPDATE … SET, DELETE FROM, INSERT INTO … VALUES. A semicolon or an empty line ends a statement; each runs as the MongoDB statement shown with its result."
          : 'Statements as in mongosh: db.orders.find({ status: "paid" }).sort({ total: -1 }), updateMany, deleteMany, aggregate, runCommand, show dbs, use …'}{" "}
        Ctrl+Enter runs the statement under the cursor, Tab completes.
        {locked && " Writes are locked on this production connection: only reads run."}
      </p>

      <div className="min-h-0 flex-1 space-y-2 overflow-auto p-3">
        {entries.length === 0 && <p className="text-muted">Results appear here, the latest first.</p>}
        {entries.map((entry) => (
          <Result key={entry.id} entry={entry} onCode={setCoding} />
        ))}
      </div>
      {coding && <CodeDialog query={coding} onClose={() => setCoding(null)} />}
      {confirmDialog}
      {planned && (
        <DryRunDialog
          writes={planned.writes}
          production={production}
          onRun={() => planned.answer(true)}
          onCancel={() => planned.answer(false)}
        />
      )}
    </div>
  );
}
