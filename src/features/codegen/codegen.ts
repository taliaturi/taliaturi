import type { ShellStatement } from "../../lib/shellSyntax";
import type { EJson } from "../../services/mongoApiService";

// A query as code for the official drivers: the values written with each driver's own types, and,
// when asked, the program around them. The connection string comes from MONGODB_URI, so that no
// password ends up in the code.

export type CodeLanguage = "node" | "python" | "java" | "csharp";

export const LANGUAGES: { id: CodeLanguage; label: string }[] = [
  { id: "node", label: "Node.js" },
  { id: "python", label: "Python" },
  { id: "java", label: "Java" },
  { id: "csharp", label: "C#" },
];

export type CodeQuery =
  | {
      kind: "find";
      database: string;
      collection: string;
      filter: EJson;
      projection: EJson | null;
      sort: EJson | null;
      skip: number | null;
      limit: number | null;
    }
  | { kind: "aggregate"; database: string; collection: string; pipeline: EJson[] };

// ---------------------------------------------------------------------------------------------
// Values

type Value =
  | { t: "null" }
  | { t: "bool"; v: boolean }
  | { t: "int"; v: string }
  | { t: "long"; v: string }
  | { t: "double"; v: string }
  | { t: "decimal"; v: string }
  | { t: "string"; v: string }
  | { t: "oid"; v: string }
  | { t: "date"; millis: number }
  | { t: "regex"; pattern: string; options: string }
  | { t: "binary"; base64: string; subType: number }
  | { t: "timestamp"; time: number; increment: number }
  | { t: "minKey" }
  | { t: "maxKey" }
  | { t: "array"; items: Value[] }
  | { t: "object"; entries: [string, Value][] };

type EJsonObject = { [key: string]: EJson };
const isObject = (value: EJson): value is EJsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const INT32 = 2 ** 31;

function hexToBase64(hex: string): string {
  const bytes = hex.match(/../g)?.map((pair) => parseInt(pair, 16)) ?? [];
  return btoa(String.fromCharCode(...bytes));
}

// Canonical or relaxed Extended JSON, or values as the shell reads them, into typed values.
export function toValue(value: EJson): Value {
  if (value === null) return { t: "null" };
  if (typeof value === "boolean") return { t: "bool", v: value };
  if (typeof value === "string") return { t: "string", v: value };
  if (typeof value === "number") {
    if (!Number.isInteger(value)) return { t: "double", v: String(value) };
    return Math.abs(value) < INT32 ? { t: "int", v: String(value) } : { t: "long", v: String(value) };
  }
  if (Array.isArray(value)) return { t: "array", items: value.map(toValue) };

  const keys = Object.keys(value);
  const inner = value[keys[0]];
  if (keys.length === 1) {
    switch (keys[0]) {
      case "$numberInt":
        if (typeof inner === "string") return { t: "int", v: inner };
        break;
      case "$numberLong":
        if (typeof inner === "string") return { t: "long", v: inner };
        break;
      case "$numberDouble":
        if (typeof inner === "string") return { t: "double", v: inner };
        break;
      case "$numberDecimal":
        if (typeof inner === "string") return { t: "decimal", v: inner };
        break;
      case "$oid":
        if (typeof inner === "string") return { t: "oid", v: inner };
        break;
      case "$date": {
        const millis = isObject(inner)
          ? Number(inner.$numberLong)
          : typeof inner === "string"
            ? Date.parse(inner)
            : typeof inner === "number"
              ? inner
              : NaN;
        if (!Number.isNaN(millis)) return { t: "date", millis };
        break;
      }
      case "$regularExpression":
        if (isObject(inner) && typeof inner.pattern === "string") {
          return { t: "regex", pattern: inner.pattern, options: String(inner.options ?? "") };
        }
        break;
      case "$binary":
        if (isObject(inner) && typeof inner.base64 === "string") {
          return { t: "binary", base64: inner.base64, subType: parseInt(String(inner.subType ?? "0"), 16) };
        }
        break;
      case "$uuid":
        if (typeof inner === "string") return { t: "binary", base64: hexToBase64(inner.replace(/-/g, "")), subType: 4 };
        break;
      case "$timestamp":
        if (isObject(inner)) return { t: "timestamp", time: Number(inner.t), increment: Number(inner.i) };
        break;
      case "$minKey":
        return { t: "minKey" };
      case "$maxKey":
        return { t: "maxKey" };
      case "$undefined":
        return { t: "null" };
    }
  }

  return { t: "object", entries: Object.entries(value).map(([key, item]) => [key, toValue(item)]) };
}

// ---------------------------------------------------------------------------------------------
// Writing

const WIDTH = 72;
const quote = (text: string) => JSON.stringify(text);

// Items on one line when short, otherwise one per line.
function group(open: string, items: string[], close: string, indent: string, step: string): string {
  const line = `${open}${items.join(", ")}${close}`;
  if (line.length + indent.length <= WIDTH && !line.includes("\n")) return line;
  const inner = indent + step;
  return `${open.trimEnd()}\n${items.map((item) => inner + item).join(",\n")}\n${indent}${close.trimStart()}`;
}

const asDouble = (text: string) => (/^-?\d+$/.test(text) ? `${text}.0` : text);

interface Writer {
  imports: Set<string>;
  value: (value: Value, indent: string) => string;
}

function utcParts(millis: number) {
  const date = new Date(millis);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
    millisecond: date.getUTCMilliseconds(),
  };
}

function nodeWriter(): Writer {
  const imports = new Set<string>();
  const use = (name: string) => imports.add(name);
  const key = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : quote(name));

  const value = (item: Value, indent: string): string => {
    switch (item.t) {
      case "null":
        return "null";
      case "bool":
        return String(item.v);
      case "int":
        return item.v;
      case "double":
        return item.v;
      case "long":
        use("Long");
        return `Long.fromString(${quote(item.v)})`;
      case "decimal":
        use("Decimal128");
        return `Decimal128.fromString(${quote(item.v)})`;
      case "string":
        return quote(item.v);
      case "oid":
        use("ObjectId");
        return `new ObjectId(${quote(item.v)})`;
      case "date":
        return `new Date(${quote(new Date(item.millis).toISOString())})`;
      case "regex":
        return `/${item.pattern.replace(/\//g, "\\/")}/${item.options}`;
      case "binary":
        use("Binary");
        return `new Binary(Buffer.from(${quote(item.base64)}, "base64"), ${item.subType})`;
      case "timestamp":
        use("Timestamp");
        return `new Timestamp({ t: ${item.time}, i: ${item.increment} })`;
      case "minKey":
        use("MinKey");
        return "new MinKey()";
      case "maxKey":
        use("MaxKey");
        return "new MaxKey()";
      case "array":
        if (item.items.length === 0) return "[]";
        return group(
          "[",
          item.items.map((inner) => value(inner, indent + "  ")),
          "]",
          indent,
          "  ",
        );
      case "object":
        if (item.entries.length === 0) return "{}";
        return group(
          "{ ",
          item.entries.map(([name, inner]) => `${key(name)}: ${value(inner, indent + "  ")}`),
          " }",
          indent,
          "  ",
        );
    }
  };

  return { imports, value };
}

function pythonWriter(): Writer {
  const imports = new Set<string>();
  const use = (name: string) => imports.add(name);

  const value = (item: Value, indent: string): string => {
    switch (item.t) {
      case "null":
        return "None";
      case "bool":
        return item.v ? "True" : "False";
      case "int":
        return item.v;
      case "double":
        if (item.v === "Infinity") return 'float("inf")';
        if (item.v === "-Infinity") return 'float("-inf")';
        if (item.v === "NaN") return 'float("nan")';
        return asDouble(item.v);
      case "long":
        use("bson:Int64");
        return `Int64(${item.v})`;
      case "decimal":
        use("bson:Decimal128");
        return `Decimal128(${quote(item.v)})`;
      case "string":
        return quote(item.v);
      case "oid":
        use("bson:ObjectId");
        return `ObjectId(${quote(item.v)})`;
      case "date": {
        use("datetime:datetime");
        use("datetime:timezone");
        const { year, month, day, hour, minute, second, millisecond } = utcParts(item.millis);
        const time = millisecond > 0 ? [hour, minute, second, millisecond * 1000] : [hour, minute, second];
        return `datetime(${[year, month, day, ...time].join(", ")}, tzinfo=timezone.utc)`;
      }
      case "regex":
        use("bson:Regex");
        return `Regex(${quote(item.pattern)}, ${quote(item.options)})`;
      case "binary":
        use("bson:Binary");
        use("base64");
        return `Binary(base64.b64decode(${quote(item.base64)}), ${item.subType})`;
      case "timestamp":
        use("bson:Timestamp");
        return `Timestamp(${item.time}, ${item.increment})`;
      case "minKey":
        use("bson:MinKey");
        return "MinKey()";
      case "maxKey":
        use("bson:MaxKey");
        return "MaxKey()";
      case "array":
        if (item.items.length === 0) return "[]";
        return group(
          "[",
          item.items.map((inner) => value(inner, indent + "    ")),
          "]",
          indent,
          "    ",
        );
      case "object":
        if (item.entries.length === 0) return "{}";
        return group(
          "{",
          item.entries.map(([name, inner]) => `${quote(name)}: ${value(inner, indent + "    ")}`),
          "}",
          indent,
          "    ",
        );
    }
  };

  return { imports, value };
}

function javaWriter(): Writer {
  const imports = new Set<string>(["org.bson.Document"]);
  const use = (name: string) => imports.add(name);

  const value = (item: Value, indent: string): string => {
    switch (item.t) {
      case "null":
        return "null";
      case "bool":
        return String(item.v);
      case "int":
        return item.v;
      case "double":
        if (item.v === "Infinity") return "Double.POSITIVE_INFINITY";
        if (item.v === "-Infinity") return "Double.NEGATIVE_INFINITY";
        if (item.v === "NaN") return "Double.NaN";
        return asDouble(item.v);
      case "long":
        return `${item.v}L`;
      case "decimal":
        use("org.bson.types.Decimal128");
        use("java.math.BigDecimal");
        return `new Decimal128(new BigDecimal(${quote(item.v)}))`;
      case "string":
        return quote(item.v);
      case "oid":
        use("org.bson.types.ObjectId");
        return `new ObjectId(${quote(item.v)})`;
      case "date":
        use("java.util.Date");
        use("java.time.Instant");
        return `Date.from(Instant.parse(${quote(new Date(item.millis).toISOString())}))`;
      case "regex":
        use("org.bson.BsonRegularExpression");
        return `new BsonRegularExpression(${quote(item.pattern)}, ${quote(item.options)})`;
      case "binary":
        use("org.bson.types.Binary");
        use("java.util.Base64");
        return `new Binary((byte) ${item.subType}, Base64.getDecoder().decode(${quote(item.base64)}))`;
      case "timestamp":
        use("org.bson.BsonTimestamp");
        return `new BsonTimestamp(${item.time}, ${item.increment})`;
      case "minKey":
        use("org.bson.types.MinKey");
        return "new MinKey()";
      case "maxKey":
        use("org.bson.types.MaxKey");
        return "new MaxKey()";
      case "array":
        use("java.util.Arrays");
        if (item.items.length === 0) return "Arrays.asList()";
        return group(
          "Arrays.asList(",
          item.items.map((inner) => value(inner, indent + "        ")),
          ")",
          indent,
          "        ",
        );
      case "object": {
        if (item.entries.length === 0) return "new Document()";
        const inner = indent + "        ";
        const [[firstKey, firstValue], ...rest] = item.entries;
        const parts = [
          `new Document(${quote(firstKey)}, ${value(firstValue, inner)})`,
          ...rest.map(([name, entry]) => `.append(${quote(name)}, ${value(entry, inner)})`),
        ];
        const line = parts.join("");
        if (line.length + indent.length <= WIDTH && !line.includes("\n")) return line;
        return [parts[0], ...parts.slice(1).map((part) => inner + part)].join("\n");
      }
    }
  };

  return { imports, value };
}

function csharpWriter(): Writer {
  const imports = new Set<string>();

  const value = (item: Value, indent: string): string => {
    switch (item.t) {
      case "null":
        return "BsonNull.Value";
      case "bool":
        return String(item.v);
      case "int":
        return item.v;
      case "double":
        if (item.v === "Infinity") return "double.PositiveInfinity";
        if (item.v === "-Infinity") return "double.NegativeInfinity";
        if (item.v === "NaN") return "double.NaN";
        return asDouble(item.v);
      case "long":
        return `${item.v}L`;
      case "decimal":
        return `Decimal128.Parse(${quote(item.v)})`;
      case "string":
        return quote(item.v);
      case "oid":
        return `new ObjectId(${quote(item.v)})`;
      case "date": {
        const { year, month, day, hour, minute, second, millisecond } = utcParts(item.millis);
        return `new DateTime(${[year, month, day, hour, minute, second, millisecond].join(", ")}, DateTimeKind.Utc)`;
      }
      case "regex":
        return `new BsonRegularExpression(${quote(item.pattern)}, ${quote(item.options)})`;
      case "binary":
        return `new BsonBinaryData(Convert.FromBase64String(${quote(item.base64)}), (BsonBinarySubType)${item.subType})`;
      case "timestamp":
        return `new BsonTimestamp(${item.time}, ${item.increment})`;
      case "minKey":
        return "BsonMinKey.Value";
      case "maxKey":
        return "BsonMaxKey.Value";
      case "array":
        if (item.items.length === 0) return "new BsonArray()";
        return group(
          "new BsonArray { ",
          item.items.map((inner) => value(inner, indent + "    ")),
          " }",
          indent,
          "    ",
        );
      case "object":
        if (item.entries.length === 0) return "new BsonDocument()";
        return group(
          "new BsonDocument { ",
          item.entries.map(([name, inner]) => `{ ${quote(name)}, ${value(inner, indent + "    ")} }`),
          " }",
          indent,
          "    ",
        );
    }
  };

  return { imports, value };
}

// ---------------------------------------------------------------------------------------------
// Programs

const URI = "mongodb://localhost:27017";

const indentLines = (text: string, indent: string) =>
  text
    .split("\n")
    .map((line) => (line ? indent + line : line))
    .join("\n");

const isEmptyObject = (value: EJson | null) => value === null || (isObject(value) && Object.keys(value).length === 0);

function node(query: CodeQuery, program: boolean): string {
  const writer = nodeWriter();
  const write = (value: EJson) => writer.value(toValue(value), "");
  const lines: string[] = [];

  if (query.kind === "find") {
    lines.push(`const filter = ${write(query.filter)};`);
    let call = "collection.find(filter";
    if (!isEmptyObject(query.projection)) {
      lines.push(`const projection = ${write(query.projection!)};`);
      call += ", { projection }";
    }
    call += ")";
    if (!isEmptyObject(query.sort)) call += `.sort(${write(query.sort!)})`;
    if (query.skip) call += `.skip(${query.skip})`;
    if (query.limit) call += `.limit(${query.limit})`;
    lines.push(`const documents = await ${call}.toArray();`);
  } else {
    lines.push(`const pipeline = ${write(query.pipeline)};`);
    lines.push("const documents = await collection.aggregate(pipeline).toArray();");
  }

  if (!program) return lines.join("\n");

  const names = ["MongoClient", ...[...writer.imports].sort()];
  return [
    `const { ${names.join(", ")} } = require("mongodb");`,
    "",
    "async function main() {",
    `  const client = new MongoClient(process.env.MONGODB_URI ?? ${quote(URI)});`,
    "  try {",
    `    const collection = client.db(${quote(query.database)}).collection(${quote(query.collection)});`,
    indentLines(lines.join("\n"), "    "),
    "    console.log(documents);",
    "  } finally {",
    "    await client.close();",
    "  }",
    "}",
    "",
    "main().catch(console.error);",
  ].join("\n");
}

function python(query: CodeQuery, program: boolean): string {
  const writer = pythonWriter();
  const write = (value: EJson) => writer.value(toValue(value), "");
  const lines: string[] = [];

  if (query.kind === "find") {
    lines.push(`query = ${write(query.filter)}`);
    let call = "collection.find(query";
    if (!isEmptyObject(query.projection)) {
      lines.push(`projection = ${write(query.projection!)}`);
      call += ", projection";
    }
    call += ")";
    if (!isEmptyObject(query.sort) && isObject(query.sort!)) {
      // PyMongo takes the sort as a list of (field, direction) pairs.
      const pairs = Object.entries(query.sort).map(([field, direction]) => `(${quote(field)}, ${write(direction)})`);
      call += `.sort([${pairs.join(", ")}])`;
    }
    if (query.skip) call += `.skip(${query.skip})`;
    if (query.limit) call += `.limit(${query.limit})`;
    lines.push(`documents = list(${call})`);
  } else {
    lines.push(`pipeline = ${write(query.pipeline)}`);
    lines.push("documents = list(collection.aggregate(pipeline))");
  }

  if (!program) return lines.join("\n");

  const modules = [...writer.imports].filter((name) => !name.includes(":"));
  const from = new Map<string, string[]>();
  for (const name of writer.imports) {
    if (!name.includes(":")) continue;
    const [module, item] = name.split(":");
    from.set(module, [...(from.get(module) ?? []), item]);
  }
  const standard = [
    "import os",
    ...modules.sort().map((module) => `import ${module}`),
    ...(from.has("datetime") ? [`from datetime import ${from.get("datetime")!.sort().join(", ")}`] : []),
  ];
  const external = [
    ...(from.has("bson") ? [`from bson import ${from.get("bson")!.sort().join(", ")}`] : []),
    "from pymongo import MongoClient",
  ];

  return [
    ...standard,
    "",
    ...external,
    "",
    `client = MongoClient(os.environ.get("MONGODB_URI", ${quote(URI)}))`,
    `collection = client[${quote(query.database)}][${quote(query.collection)}]`,
    "",
    ...lines,
    "for document in documents:",
    "    print(document)",
  ].join("\n");
}

function java(query: CodeQuery, program: boolean): string {
  const writer = javaWriter();
  const write = (value: EJson, indent = "") => writer.value(toValue(value), indent);
  const lines: string[] = [];
  writer.imports.add("java.util.ArrayList");
  writer.imports.add("java.util.List");

  if (query.kind === "find") {
    lines.push(`Document filter = ${write(query.filter)};`);
    let call = "collection.find(filter)";
    if (!isEmptyObject(query.projection)) call += `\n        .projection(${write(query.projection!, "        ")})`;
    if (!isEmptyObject(query.sort)) call += `\n        .sort(${write(query.sort!, "        ")})`;
    if (query.skip) call += `\n        .skip(${query.skip})`;
    if (query.limit) call += `\n        .limit(${query.limit})`;
    lines.push(`List<Document> documents = ${call}\n        .into(new ArrayList<>());`);
  } else {
    writer.imports.add("java.util.Arrays");
    const stages = query.pipeline.map((stage) => write(stage, "        "));
    lines.push(
      stages.length === 0
        ? "List<Document> pipeline = Arrays.asList();"
        : `List<Document> pipeline = Arrays.asList(\n${stages.map((stage) => `        ${stage}`).join(",\n")});`,
    );
    lines.push("List<Document> documents = collection.aggregate(pipeline).into(new ArrayList<>());");
  }

  if (!program) return lines.join("\n");

  writer.imports.add("com.mongodb.client.MongoClient");
  writer.imports.add("com.mongodb.client.MongoClients");
  writer.imports.add("com.mongodb.client.MongoCollection");
  return [
    ...[...writer.imports].sort().map((name) => `import ${name};`),
    "",
    "public class Query {",
    "    public static void main(String[] args) {",
    `        String uri = System.getenv().getOrDefault("MONGODB_URI", ${quote(URI)});`,
    "        try (MongoClient client = MongoClients.create(uri)) {",
    `            MongoCollection<Document> collection = client.getDatabase(${quote(query.database)}).getCollection(${quote(query.collection)});`,
    indentLines(lines.join("\n"), "            "),
    "            documents.forEach(document -> System.out.println(document.toJson()));",
    "        }",
    "    }",
    "}",
  ].join("\n");
}

function csharp(query: CodeQuery, program: boolean): string {
  const writer = csharpWriter();
  const write = (value: EJson) => writer.value(toValue(value), "");
  const lines: string[] = [];

  if (query.kind === "find") {
    lines.push(`var filter = ${write(query.filter)};`);
    let call = "collection.Find(filter)";
    if (!isEmptyObject(query.projection)) {
      lines.push(`var projection = ${write(query.projection!)};`);
      call += ".Project<BsonDocument>(projection)";
    }
    if (!isEmptyObject(query.sort)) {
      lines.push(`var sort = ${write(query.sort!)};`);
      call += ".Sort(sort)";
    }
    if (query.skip) call += `.Skip(${query.skip})`;
    if (query.limit) call += `.Limit(${query.limit})`;
    lines.push(`var documents = ${call}.ToList();`);
  } else {
    const stages = query.pipeline.map((stage) => writer.value(toValue(stage), "    "));
    lines.push(
      stages.length === 0
        ? "var pipeline = new BsonDocument[0];"
        : `var pipeline = new[]\n{\n${stages.map((stage) => `    ${stage}`).join(",\n")}\n};`,
    );
    lines.push("var documents = collection.Aggregate<BsonDocument>(pipeline).ToList();");
  }

  if (!program) return lines.join("\n");

  return [
    "using System;",
    "using MongoDB.Bson;",
    "using MongoDB.Driver;",
    "",
    `var uri = Environment.GetEnvironmentVariable("MONGODB_URI") ?? ${quote(URI)};`,
    "var client = new MongoClient(uri);",
    `var collection = client.GetDatabase(${quote(query.database)}).GetCollection<BsonDocument>(${quote(query.collection)});`,
    "",
    ...lines,
    "foreach (var document in documents)",
    "{",
    "    Console.WriteLine(document);",
    "}",
  ].join("\n");
}

// The query as code; `program` adds the imports, the connection and the printing of the results.
export function generateCode(query: CodeQuery, language: CodeLanguage, program: boolean): string {
  switch (language) {
    case "node":
      return node(query, program);
    case "python":
      return python(query, program);
    case "java":
      return java(query, program);
    case "csharp":
      return csharp(query, program);
  }
}

// A find() or aggregate() of the shell as a query, or null for statements code isn't made for.
export function queryOfStatement(statement: ShellStatement, database: string): CodeQuery | null {
  if ("use" in statement || statement.target !== "collection") return null;
  const { collection, method, args, chain } = statement;

  if (method === "aggregate") {
    return Array.isArray(args[0]) ? { kind: "aggregate", database, collection, pipeline: args[0] } : null;
  }
  if (method !== "find") return null;

  const query: CodeQuery = {
    kind: "find",
    database,
    collection,
    filter: args[0] ?? {},
    projection: args[1] ?? null,
    sort: null,
    skip: null,
    limit: null,
  };
  for (const link of chain) {
    const value = link.args[0] ?? null;
    if (link.method === "sort") query.sort = value;
    else if (link.method === "projection" || link.method === "project") query.projection = value;
    else if (link.method === "skip" && typeof value === "number") query.skip = value;
    else if (link.method === "limit" && typeof value === "number") query.limit = value;
    else if (link.method !== "toArray" && link.method !== "pretty") return null;
  }
  return query;
}
