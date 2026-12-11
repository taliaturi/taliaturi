import type { ShellStatement } from "../../lib/shellSyntax";
import type { EJson } from "../../services/mongoApiService";

export interface StatementSpan {
  text: string;
  start: number;
  end: number;
}

// The statements of a script: a semicolon or the end of a line ends one, unless the line goes on
// with a method (".sort(…)") or a bracket is still open.
export function splitStatements(script: string): StatementSpan[] {
  const spans: StatementSpan[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  let index = 0;

  const close = (end: number) => {
    const text = script.slice(start, end);
    const leading = text.length - text.trimStart().length;
    if (text.trim())
      spans.push({ text: text.trim(), start: start + leading, end: start + leading + text.trim().length });
    start = end + 1;
  };

  while (index < script.length) {
    const character = script[index];

    if (quote) {
      if (character === "\\") index += 1;
      else if (character === quote || character === "\n") quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (script.startsWith("//", index)) {
      const end = script.indexOf("\n", index);
      // A line that is only a comment belongs to no statement.
      if (!script.slice(start, index).trim()) start = end < 0 ? script.length : end + 1;
      index = end < 0 ? script.length : end;
      continue;
    } else if ("{[(".includes(character)) {
      depth += 1;
    } else if ("}])".includes(character)) {
      depth = Math.max(depth - 1, 0);
    } else if (character === ";" && depth === 0) {
      close(index);
    } else if (character === "\n" && depth === 0) {
      const next = /^\s*(.)/.exec(script.slice(index + 1));
      if (!next || next[1] !== ".") close(index);
    }
    index += 1;
  }

  close(script.length);
  return spans;
}

// The statement the cursor is in, or the closest one before it.
export function statementAt(script: string, cursor: number): StatementSpan | null {
  return spanAt(splitStatements(script), cursor);
}

export function spanAt(spans: StatementSpan[], cursor: number): StatementSpan | null {
  return (
    spans.find((span) => cursor >= span.start && cursor <= span.end) ??
    [...spans].reverse().find((span) => span.end <= cursor) ??
    spans[0] ??
    null
  );
}

const READS = new Set([
  "find",
  "findOne",
  "countDocuments",
  "estimatedDocumentCount",
  "count",
  "distinct",
  "getIndexes",
  "stats",
]);
const READ_COMMANDS = new Set([
  "ping",
  "hello",
  "isMaster",
  "buildInfo",
  "serverStatus",
  "hostInfo",
  "dbStats",
  "collStats",
  "listCollections",
  "listIndexes",
  "listDatabases",
  "connectionStatus",
  "currentOp",
  "count",
  "distinct",
  "find",
  "explain",
  "usersInfo",
  "rolesInfo",
]);

const writesThrough = (stages: EJson) =>
  Array.isArray(stages) &&
  stages.some((stage) => typeof stage === "object" && stage !== null && ("$out" in stage || "$merge" in stage));

// Whether a statement changes data: on production it asks first.
export function isWrite(statement: ShellStatement): boolean {
  if ("use" in statement || statement.target === "databases") return false;
  if (statement.target === "database") {
    if (statement.method === "getCollectionNames" || statement.method === "stats" || statement.method === "getName")
      return false;
    if (statement.method !== "runCommand" && statement.method !== "adminCommand") return true;
    const command = statement.args[0];
    if (typeof command !== "object" || command === null || Array.isArray(command)) return true;
    const name = Object.keys(command)[0] ?? "";
    return !(READ_COMMANDS.has(name) || (name === "aggregate" && !writesThrough(command.pipeline)));
  }
  if (statement.method === "aggregate") return writesThrough(statement.args[0]);
  return !READS.has(statement.method);
}

export const COLLECTION_METHODS: { name: string; signature: string }[] = [
  { name: "find", signature: "find(filter, projection)" },
  { name: "findOne", signature: "findOne(filter, projection)" },
  { name: "countDocuments", signature: "countDocuments(filter)" },
  { name: "estimatedDocumentCount", signature: "estimatedDocumentCount()" },
  { name: "distinct", signature: 'distinct("field", filter)' },
  { name: "aggregate", signature: "aggregate([stages])" },
  { name: "insertOne", signature: "insertOne(document)" },
  { name: "insertMany", signature: "insertMany([documents])" },
  { name: "updateOne", signature: "updateOne(filter, update, { upsert })" },
  { name: "updateMany", signature: "updateMany(filter, update, { upsert })" },
  { name: "replaceOne", signature: "replaceOne(filter, document, { upsert })" },
  { name: "deleteOne", signature: "deleteOne(filter)" },
  { name: "deleteMany", signature: "deleteMany(filter)" },
  { name: "createIndex", signature: "createIndex(keys, options)" },
  { name: "dropIndex", signature: 'dropIndex("name")' },
  { name: "getIndexes", signature: "getIndexes()" },
  { name: "stats", signature: "stats()" },
  { name: "drop", signature: "drop()" },
];

const FIND_CHAIN = ["sort", "limit", "skip", "projection", "count", "explain"];

const DATABASE_METHODS = [
  "getCollectionNames()",
  "runCommand({ })",
  "adminCommand({ })",
  "stats()",
  'getCollection("")',
  "dropDatabase()",
];

const OPERATORS = [
  // Query
  "$eq",
  "$ne",
  "$gt",
  "$gte",
  "$lt",
  "$lte",
  "$in",
  "$nin",
  "$exists",
  "$type",
  "$regex",
  "$and",
  "$or",
  "$nor",
  "$not",
  "$elemMatch",
  "$size",
  "$all",
  "$expr",
  "$text",
  "$mod",
  // Update
  "$set",
  "$unset",
  "$inc",
  "$mul",
  "$rename",
  "$push",
  "$pull",
  "$addToSet",
  "$pop",
  "$min",
  "$max",
  "$currentDate",
  "$setOnInsert",
  // Stages
  "$match",
  "$project",
  "$group",
  "$sort",
  "$limit",
  "$skip",
  "$unwind",
  "$lookup",
  "$addFields",
  "$count",
  "$facet",
  "$replaceRoot",
  "$sample",
  "$out",
  "$merge",
  // Expressions
  "$sum",
  "$avg",
  "$first",
  "$last",
  "$push",
  "$concat",
  "$cond",
  "$ifNull",
  "$dateToString",
  "$toString",
  "$toInt",
  "$multiply",
  "$divide",
  "$add",
  "$subtract",
];

export interface Completion {
  label: string;
  // What replaces the word being typed.
  insert: string;
  detail?: string;
}

export interface CompletionContext {
  collections: string[];
  databases: string[];
  // Field names of a collection, when known.
  fieldsOf: (collection: string) => string[];
}

const startsWith = (candidate: string, typed: string) => candidate.toLowerCase().startsWith(typed.toLowerCase());

// What can complete the word before the cursor, and where that word starts.
export function completions(
  script: string,
  cursor: number,
  context: CompletionContext,
): { from: number; items: Completion[] } | null {
  const before = script.slice(0, cursor);
  const line = before.slice(before.lastIndexOf("\n") + 1);

  const use = /^\s*use\s+(\w*)$/.exec(line);
  if (use) {
    return {
      from: cursor - use[1].length,
      items: context.databases
        .filter((name) => startsWith(name, use[1]))
        .map((name) => ({ label: name, insert: name })),
    };
  }
  const show = /^\s*show\s+(\w*)$/.exec(line);
  if (show) {
    return {
      from: cursor - show[1].length,
      items: ["dbs", "collections"]
        .filter((name) => startsWith(name, show[1]))
        .map((name) => ({ label: name, insert: name })),
    };
  }

  // db.<word>: collections and the database's methods.
  const onDatabase = /(?:^|[^\w.$])db\.(\w*)$/.exec(before);
  if (onDatabase) {
    const typed = onDatabase[1];
    return {
      from: cursor - typed.length,
      items: [
        ...context.collections
          .filter((name) => startsWith(name, typed))
          .map((name) => ({ label: name, insert: name, detail: "collection" })),
        ...DATABASE_METHODS.filter((method) => startsWith(method, typed)).map((method) => ({
          label: method,
          insert: method.replace(/\(.*\)$/, "("),
          detail: "database",
        })),
      ],
    };
  }

  // db.<collection>.<word>: the collection's methods; after find(…), what can follow it.
  const onCollection = /(?:^|[^\w.$])db\.([\w.]+?)\.(\w*)$/.exec(before);
  if (onCollection) {
    const typed = onCollection[2];
    return {
      from: cursor - typed.length,
      items: COLLECTION_METHODS.filter((method) => startsWith(method.name, typed)).map((method) => ({
        label: method.name,
        insert: `${method.name}(`,
        detail: method.signature,
      })),
    };
  }
  const afterFind = /\)\s*\.(\w*)$/.exec(before);
  if (afterFind && /\.find\s*\(/.test(before)) {
    const typed = afterFind[1];
    return {
      from: cursor - typed.length,
      items: FIND_CHAIN.filter((name) => startsWith(name, typed)).map((name) => ({ label: name, insert: `${name}(` })),
    };
  }

  // Inside a document: operators after "$", field names where a key goes.
  const word = /[\w$.]*$/.exec(before)?.[0] ?? "";
  if (word.startsWith("$")) {
    return {
      from: cursor - word.length,
      items: [...new Set(OPERATORS)]
        .filter((operator) => startsWith(operator, word))
        .map((operator) => ({ label: operator, insert: operator })),
    };
  }

  const keyPosition = /[{,]\s*$/.test(before.slice(0, before.length - word.length));
  const collection = /(?:^|[^\w.$])db\.([\w.]+?)\.\w+\s*\(/g;
  let match: RegExpExecArray | null;
  let current: string | null = null;
  while ((match = collection.exec(before))) current = match[1];

  if (keyPosition && current && word) {
    return {
      from: cursor - word.length,
      items: context
        .fieldsOf(current)
        .filter((field) => startsWith(field, word) && field !== word)
        .map((field) => ({ label: field, insert: field, detail: "field" })),
    };
  }

  return null;
}

// Statements run before, newest first, without repeats.
export function remember(history: string[], statement: string, size = 100): string[] {
  return [statement, ...history.filter((other) => other !== statement)].slice(0, size);
}
