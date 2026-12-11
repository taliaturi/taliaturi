import type { EJson } from "../services/mongoApiService";

// MongoDB shell syntax: what people type in mongosh and copy from the documentation. Keys without
// quotes, single quotes, comments, trailing commas, ObjectId("…"), ISODate("…"), /regex/flags.
// Read into canonical Extended JSON, and written back from it.

export class ShellSyntaxError extends Error {
  constructor(
    message: string,
    readonly line: number,
    readonly column: number,
  ) {
    super(`${message} (line ${line}, column ${column})`);
  }
}

type EJsonObject = { [key: string]: EJson };

const IDENTIFIER_START = /[A-Za-z_$]/;
const IDENTIFIER = /[A-Za-z0-9_$.]/;
const INT32 = 2 ** 31;

class Reader {
  private position = 0;

  constructor(private readonly text: string) {}

  fail(message: string, at = this.position): never {
    const before = this.text.slice(0, at).split("\n");
    throw new ShellSyntaxError(message, before.length, before[before.length - 1].length + 1);
  }

  private skip() {
    for (;;) {
      const rest = this.text.slice(this.position);
      const space = /^\s+/.exec(rest);
      if (space) {
        this.position += space[0].length;
      } else if (rest.startsWith("//")) {
        const end = rest.indexOf("\n");
        this.position += end < 0 ? rest.length : end;
      } else if (rest.startsWith("/*")) {
        const end = rest.indexOf("*/", 2);
        if (end < 0) this.fail("A comment is never closed");
        this.position += end + 2;
      } else {
        return;
      }
    }
  }

  private peek(): string {
    this.skip();
    return this.text[this.position] ?? "";
  }

  private expect(character: string) {
    if (this.peek() !== character) {
      this.fail(this.position >= this.text.length ? `Expected ${character} before the end` : `Expected ${character}`);
    }
    this.position += 1;
  }

  end() {
    this.skip();
    if (this.position < this.text.length) this.fail("Unexpected text after the value");
  }

  private word(): string {
    this.skip();
    const start = this.position;
    if (!IDENTIFIER_START.test(this.text[this.position] ?? "")) this.fail("Expected a value");
    while (IDENTIFIER.test(this.text[this.position] ?? "")) this.position += 1;
    return this.text.slice(start, this.position);
  }

  // A name in a statement, such as db, orders or find: no dots, which separate them there.
  private name(): string {
    this.skip();
    const start = this.position;
    if (!IDENTIFIER_START.test(this.text[this.position] ?? "")) this.fail("Expected a name");
    while (/[A-Za-z0-9_$]/.test(this.text[this.position] ?? "")) this.position += 1;
    return this.text.slice(start, this.position);
  }

  private string(): string {
    const quote = this.text[this.position];
    this.position += 1;
    let result = "";

    for (;;) {
      const character = this.text[this.position];
      if (character === undefined || character === "\n") this.fail("A text is never closed");
      this.position += 1;

      if (character === quote) return result;
      if (character !== "\\") {
        result += character;
        continue;
      }

      const escaped = this.text[this.position];
      this.position += 1;
      const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", "0": "\0" };
      if (escaped === "u") {
        const hex = this.text.slice(this.position, this.position + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail("Expected four hexadecimal digits after \\u");
        result += String.fromCharCode(parseInt(hex, 16));
        this.position += 4;
      } else {
        result += simple[escaped] ?? escaped;
      }
    }
  }

  private number(): EJson {
    const match = /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(this.text.slice(this.position));
    if (!match) this.fail("Expected a number");
    this.position += match[0].length;

    const text = match[0];
    if (/^-?\d+$/.test(text)) {
      const value = Number(text);
      // Beyond what a double holds exactly, the digits travel as text.
      return Number.isSafeInteger(value) ? value : { $numberLong: BigInt(text).toString() };
    }
    return Number(text);
  }

  private regex(): EJson {
    const start = this.position;
    this.position += 1;
    let pattern = "";
    let inClass = false;

    for (;;) {
      const character = this.text[this.position];
      if (character === undefined || character === "\n") this.fail("A regular expression is never closed", start);
      this.position += 1;
      if (character === "\\") {
        pattern += character + (this.text[this.position] ?? "");
        this.position += 1;
      } else if (character === "/" && !inClass) {
        break;
      } else {
        if (character === "[") inClass = true;
        if (character === "]") inClass = false;
        pattern += character;
      }
    }

    const flags = /^[a-z]*/.exec(this.text.slice(this.position))?.[0] ?? "";
    this.position += flags.length;
    return { $regularExpression: { pattern, options: [...flags].sort().join("") } };
  }

  private arguments(): EJson[] {
    this.expect("(");
    const values: EJson[] = [];
    while (this.peek() !== ")") {
      values.push(this.value());
      if (this.peek() === ",") this.position += 1;
      else break;
    }
    this.expect(")");
    return values;
  }

  private call(name: string, at: number): EJson {
    const args = this.arguments();
    const text = (index: number) => {
      const value = args[index];
      if (typeof value === "string") return value;
      if (typeof value === "number") return String(value);
      return this.fail(`${name} takes a value in quotes`, at);
    };

    switch (name) {
      case "ObjectId": {
        if (args.length === 0) return this.fail("ObjectId needs its 24 hexadecimal characters", at);
        const hex = text(0);
        if (!/^[0-9a-fA-F]{24}$/.test(hex)) this.fail("An ObjectId is 24 hexadecimal characters", at);
        return { $oid: hex.toLowerCase() };
      }
      case "ISODate":
      case "Date": {
        const millis = args.length === 0 ? Date.now() : typeof args[0] === "number" ? args[0] : Date.parse(text(0));
        if (Number.isNaN(millis)) this.fail(`${text(0)} is not a date`, at);
        return { $date: { $numberLong: String(Math.trunc(millis)) } };
      }
      case "NumberInt": {
        const value = Number(text(0));
        if (!Number.isInteger(value) || Math.abs(value) >= INT32)
          this.fail("NumberInt takes a 32-bit whole number", at);
        return { $numberInt: String(value) };
      }
      case "NumberLong":
        if (!/^-?\d+$/.test(text(0))) this.fail("NumberLong takes a whole number", at);
        return { $numberLong: text(0) };
      case "NumberDecimal":
      case "Decimal128":
        return { $numberDecimal: text(0) };
      case "UUID":
        return { $uuid: text(0).toLowerCase() };
      case "Timestamp":
        return { $timestamp: { t: Number(args[0] ?? 0), i: Number(args[1] ?? 0) } };
      case "BinData":
        return { $binary: { base64: text(1), subType: Number(args[0]).toString(16).padStart(2, "0") } };
      default:
        return this.fail(`${name}(…) is not something Taliaturi can read`, at);
    }
  }

  // db.<collection>.<method>(…).<method>(…), db.<method>(…), show …, use …
  statement(): ShellStatement {
    const start = this.position;
    const first = this.name();

    if (first === "show") {
      const what = this.name();
      if (what === "dbs" || what === "databases") return { target: "databases" };
      if (what === "collections" || what === "tables") return { target: "database", method: "getCollectionNames", args: [] };
      return this.fail(`show ${what} is not something Taliaturi runs: try show dbs or show collections`, start);
    }
    if (first === "use") return { use: this.name() };
    if (first !== "db") return this.fail("A statement starts with db., show or use", start);

    // Names until one is called: db.audit.log.find() works on the collection "audit.log".
    const names: string[] = [];
    let method: string | null = null;
    while (this.peek() === "." || this.peek() === "[") {
      if (this.peek() === "[") {
        this.position += 1;
        const next = this.peek();
        if (next !== '"' && next !== "'") this.fail("Put the collection's name in quotes: db[\"name\"]");
        names.push(this.string());
        this.expect("]");
        continue;
      }
      this.position += 1;
      const name = this.name();
      if (this.peek() === "(") {
        method = name;
        break;
      }
      names.push(name);
    }

    if (method === null) return this.fail("Call a method, such as db.orders.find()", start);
    let args = this.arguments();

    // db.getCollection("orders").find(…) names its collection with a value.
    if (names.length === 0 && method === "getCollection") {
      if (typeof args[0] !== "string") this.fail("getCollection takes the collection's name in quotes", start);
      names.push(args[0] as string);
      this.expect(".");
      method = this.name();
      args = this.arguments();
    }

    if (names.length === 0) return { target: "database", method, args };

    const chain: { method: string; args: EJson[] }[] = [];
    while (this.peek() === ".") {
      this.position += 1;
      const name = this.name();
      chain.push({ method: name, args: this.arguments() });
    }

    return { target: "collection", collection: names.join("."), method, args, chain };
  }

  value(): EJson {
    const next = this.peek();
    const at = this.position;

    if (next === "{") return this.object();
    if (next === "[") return this.array();
    if (next === '"' || next === "'") return this.string();
    if (next === "/") return this.regex();
    if (next === "-" || next === "." || /\d/.test(next)) return this.number();

    const word = this.word();
    switch (word) {
      case "true":
        return true;
      case "false":
        return false;
      case "null":
        return null;
      case "undefined":
        return { $undefined: true };
      case "MinKey":
      case "MaxKey":
        if (this.peek() === "(") this.arguments();
        return { [word === "MinKey" ? "$minKey" : "$maxKey"]: 1 };
      case "new":
        return this.call(this.word(), at);
      default:
        if (this.peek() !== "(") this.fail(`${word} is not a value: put text in quotes`, at);
        return this.call(word, at);
    }
  }

  private object(): EJsonObject {
    this.expect("{");
    const result: EJsonObject = {};

    while (this.peek() !== "}") {
      const at = this.position;
      const next = this.peek();
      const key = next === '"' || next === "'" ? this.string() : this.word();
      if (Object.prototype.hasOwnProperty.call(result, key)) this.fail(`${key} is written twice`, at);
      this.expect(":");
      result[key] = this.value();
      if (this.peek() === ",") this.position += 1;
      else break;
    }

    this.expect("}");
    return result;
  }

  private array(): EJson[] {
    this.expect("[");
    const result: EJson[] = [];

    while (this.peek() !== "]") {
      result.push(this.value());
      if (this.peek() === ",") this.position += 1;
      else break;
    }

    this.expect("]");
    return result;
  }
}

export type ShellStatement =
  | { target: "collection"; collection: string; method: string; args: EJson[]; chain: { method: string; args: EJson[] }[] }
  | { target: "database"; method: string; args: EJson[] }
  | { target: "databases" }
  // Switches the shell to another database.
  | { use: string };

// Reads one statement, with or without a closing semicolon.
export function parseStatement(text: string): ShellStatement {
  const reader = new Reader(text.trim().replace(/;\s*$/, ""));
  const statement = reader.statement();
  reader.end();
  return statement;
}

// Reads one value; throws a ShellSyntaxError saying where the text goes wrong.
export function parseShell(text: string): EJson {
  const reader = new Reader(text);
  const value = reader.value();
  reader.end();
  return value;
}

const isObject = (value: EJson): value is EJsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const quote = (text: string) => JSON.stringify(text);
const keyText = (key: string) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : quote(key));

// A value in shell syntax, such as an Extended JSON wrapper, or null when it is a plain object.
function special(value: EJsonObject): string | null {
  const keys = Object.keys(value);
  if (keys.length !== 1) return null;

  const inner = value[keys[0]];
  switch (keys[0]) {
    case "$oid":
      return typeof inner === "string" ? `ObjectId(${quote(inner)})` : null;
    case "$date": {
      const millis = isObject(inner) ? Number(inner.$numberLong) : typeof inner === "string" ? Date.parse(inner) : NaN;
      return Number.isNaN(millis) ? null : `ISODate(${quote(new Date(millis).toISOString())})`;
    }
    case "$numberInt":
      return typeof inner === "string" ? inner : null;
    case "$numberLong":
      return typeof inner === "string" ? `NumberLong(${quote(inner)})` : null;
    case "$numberDouble":
      return typeof inner === "string" ? (/^-?\d+$/.test(inner) ? `${inner}.0` : inner) : null;
    case "$numberDecimal":
      return typeof inner === "string" ? `NumberDecimal(${quote(inner)})` : null;
    case "$uuid":
      return typeof inner === "string" ? `UUID(${quote(inner)})` : null;
    case "$regularExpression":
      return isObject(inner) && typeof inner.pattern === "string"
        ? `/${inner.pattern.replace(/\//g, "\\/")}/${String(inner.options ?? "")}`
        : null;
    case "$timestamp":
      return isObject(inner) ? `Timestamp(${String(inner.t)}, ${String(inner.i)})` : null;
    case "$minKey":
      return "MinKey";
    case "$maxKey":
      return "MaxKey";
    default:
      return null;
  }
}

// Writes a value in shell syntax, indented, with short objects and arrays kept on one line.
export function formatShell(value: EJson, indent = 0): string {
  if (value === null) return "null";
  if (typeof value === "string") return quote(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);

  const pad = "  ".repeat(indent + 1);
  const close = "  ".repeat(indent);

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((item) => formatShell(item, indent + 1));
    const line = `[${items.join(", ")}]`;
    return line.length <= 60 && !line.includes("\n")
      ? line
      : `[\n${items.map((item) => pad + item).join(",\n")}\n${close}]`;
  }

  const written = special(value);
  if (written !== null) return written;

  const entries = Object.entries(value);
  if (entries.length === 0) return "{}";
  const parts = entries.map(([key, item]) => `${keyText(key)}: ${formatShell(item, indent + 1)}`);
  const line = `{ ${parts.join(", ")} }`;
  return line.length <= 60 && !line.includes("\n")
    ? line
    : `{\n${parts.map((part) => pad + part).join(",\n")}\n${close}}`;
}
