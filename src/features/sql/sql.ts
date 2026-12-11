import { formatShell, parseStatement, type ShellStatement } from "../../lib/shellSyntax";
import type { EJson } from "../../services/mongoApiService";
import type { Completion, StatementSpan } from "../shell/shell";

// SQL as people write it to query a table, translated into a statement of the shell: find() when
// that is enough, otherwise a pipeline. Also UPDATE, DELETE and INSERT.

export class SqlError extends Error {
  constructor(
    message: string,
    readonly at: number,
  ) {
    super(message);
  }
}

type EJsonObject = { [key: string]: EJson };

// ---------------------------------------------------------------------------------------------
// Words

type TokenKind = "word" | "name" | "number" | "string" | "symbol" | "end";

interface Token {
  kind: TokenKind;
  text: string;
  at: number;
}

const SYMBOLS = ["<=", ">=", "<>", "!=", "=", "<", ">", "(", ")", ",", ".", "*", "+", "-", ";"];

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  while (index < text.length) {
    const rest = text.slice(index);
    const space = /^\s+/.exec(rest);
    if (space) {
      index += space[0].length;
      continue;
    }
    if (rest.startsWith("--")) {
      const end = rest.indexOf("\n");
      index += end < 0 ? rest.length : end;
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/", 2);
      if (end < 0) throw new SqlError("A comment is never closed", index);
      index += end + 2;
      continue;
    }

    const at = index;
    const character = text[index];

    if (character === "'") {
      let value = "";
      index += 1;
      for (;;) {
        if (index >= text.length) throw new SqlError("A text in quotes is never closed", at);
        if (text[index] === "'") {
          // '' is a quote inside the text.
          if (text[index + 1] === "'") {
            value += "'";
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        value += text[index];
        index += 1;
      }
      tokens.push({ kind: "string", text: value, at });
      continue;
    }

    if (character === '"' || character === "`") {
      const end = text.indexOf(character, index + 1);
      if (end < 0) throw new SqlError("A quoted name is never closed", at);
      tokens.push({ kind: "name", text: text.slice(index + 1, end), at });
      index = end + 1;
      continue;
    }

    const number = /^(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)/.exec(rest);
    if (number) {
      tokens.push({ kind: "number", text: number[0], at });
      index += number[0].length;
      continue;
    }

    const word = /^[A-Za-z_$][\w$]*/.exec(rest);
    if (word) {
      tokens.push({ kind: "word", text: word[0], at });
      index += word[0].length;
      continue;
    }

    const symbol = SYMBOLS.find((candidate) => rest.startsWith(candidate));
    if (!symbol) throw new SqlError(`${character} is not something SQL here understands`, at);
    tokens.push({ kind: "symbol", text: symbol, at });
    index += symbol.length;
  }

  tokens.push({ kind: "end", text: "", at: text.length });
  return tokens;
}

const RESERVED = new Set([
  "SELECT",
  "DISTINCT",
  "FROM",
  "WHERE",
  "GROUP",
  "BY",
  "HAVING",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "NULL",
  "LIKE",
  "ILIKE",
  "BETWEEN",
  "AS",
  "ON",
  "JOIN",
  "INNER",
  "LEFT",
  "OUTER",
  "ASC",
  "DESC",
  "UPDATE",
  "SET",
  "DELETE",
  "INSERT",
  "INTO",
  "VALUES",
  "TRUE",
  "FALSE",
]);

// ---------------------------------------------------------------------------------------------
// What a statement says

const FUNCTIONS = ["COUNT", "SUM", "AVG", "MIN", "MAX"] as const;
type FunctionName = (typeof FUNCTIONS)[number];

type Expr =
  | { kind: "field"; path: string; at: number }
  | { kind: "value"; value: EJson; at: number }
  | { kind: "call"; name: FunctionName; field: string | null; distinct: boolean; at: number };

type Comparison = "=" | "!=" | "<" | "<=" | ">" | ">=";

type Condition =
  | { kind: "and" | "or"; items: Condition[] }
  | { kind: "not"; item: Condition }
  | { kind: "compare"; op: Comparison; left: Expr; right: Expr }
  | { kind: "in"; expr: Expr; values: EJson[]; negated: boolean }
  | { kind: "between"; expr: Expr; low: EJson; high: EJson; negated: boolean }
  | { kind: "like"; expr: Expr; pattern: string; insensitive: boolean; negated: boolean }
  | { kind: "null"; expr: Expr; negated: boolean };

interface Table {
  name: string;
  alias: string | null;
}

interface Join extends Table {
  left: boolean;
  on: Condition;
  at: number;
}

interface SelectItem {
  expr: Expr;
  alias: string | null;
}

interface Select {
  kind: "select";
  distinct: boolean;
  items: SelectItem[] | "*";
  from: Table;
  joins: Join[];
  where: Condition | null;
  groupBy: Expr[];
  having: Condition | null;
  orderBy: { expr: Expr; descending: boolean }[];
  limit: number | null;
  offset: number | null;
}

type Assignment =
  | { field: string; kind: "value"; value: EJson }
  | { field: string; kind: "field"; from: string }
  | { field: string; kind: "add"; amount: number };

type Statement =
  | Select
  | { kind: "update"; table: string; set: Assignment[]; where: Condition | null }
  | { kind: "delete"; table: string; where: Condition | null }
  | { kind: "insert"; table: string; columns: string[]; rows: EJson[][] };

const COMPARISONS: Record<string, Comparison> = {
  "=": "=",
  "!=": "!=",
  "<>": "!=",
  "<": "<",
  "<=": "<=",
  ">": ">",
  ">=": ">=",
};

class Parser {
  private index = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.index + offset, this.tokens.length - 1)];
  }

  private next(): Token {
    const token = this.peek();
    if (token.kind !== "end") this.index += 1;
    return token;
  }

  fail(message: string, token = this.peek()): never {
    throw new SqlError(message, token.at);
  }

  private isKeyword(word: string, offset = 0) {
    const token = this.peek(offset);
    return token.kind === "word" && token.text.toUpperCase() === word;
  }

  private acceptKeyword(...words: string[]): boolean {
    if (!words.every((word, offset) => this.isKeyword(word, offset))) return false;
    this.index += words.length;
    return true;
  }

  private expectKeyword(word: string, what = word) {
    if (!this.acceptKeyword(word)) this.fail(`Expected ${what}${this.near()}`);
  }

  private isSymbol(symbol: string) {
    const token = this.peek();
    return token.kind === "symbol" && token.text === symbol;
  }

  private acceptSymbol(symbol: string): boolean {
    if (!this.isSymbol(symbol)) return false;
    this.index += 1;
    return true;
  }

  private expectSymbol(symbol: string) {
    if (!this.acceptSymbol(symbol)) this.fail(`Expected ${symbol}${this.near()}`);
  }

  private near(): string {
    const token = this.peek();
    if (token.kind === "end") return " before the end";
    return ` before ${token.kind === "string" ? `'${token.text}'` : token.text}`;
  }

  // A name: a word that is not part of SQL, or any text in "double quotes" or `backticks`.
  private name(what: string): string {
    const token = this.peek();
    if (token.kind === "name") return this.next().text;
    if (token.kind === "word" && !RESERVED.has(token.text.toUpperCase())) return this.next().text;
    return this.fail(`Expected ${what}${this.near()}`);
  }

  // address.city, o.total, "order items".sku
  private path(): string {
    const parts = [this.name("a field")];
    while (this.acceptSymbol(".")) {
      const token = this.peek();
      // After a dot any word is a name, even one SQL uses.
      if (token.kind === "word" || token.kind === "name") parts.push(this.next().text);
      else this.fail(`Expected a field after the dot${this.near()}`);
    }
    return parts.join(".");
  }

  private alias(): string | null {
    if (this.acceptKeyword("AS")) {
      const token = this.peek();
      if (token.kind === "string") return this.next().text;
      return this.name("a name after AS");
    }
    const token = this.peek();
    if (token.kind === "name" || (token.kind === "word" && !RESERVED.has(token.text.toUpperCase()))) {
      return this.next().text;
    }
    return null;
  }

  private table(): Table {
    const name = this.path();
    return { name, alias: this.alias() };
  }

  private literal(what = "a value"): EJson {
    const expr = this.operand();
    if (expr.kind !== "value") this.fail(`Expected ${what}, such as 10 or 'paid'`);
    return expr.value;
  }

  private number(what: string): number {
    const token = this.next();
    const value = Number(token.text);
    if (token.kind !== "number" || !Number.isInteger(value)) this.fail(`${what} takes a whole number`, token);
    return value;
  }

  private operand(): Expr {
    const token = this.peek();
    const at = token.at;

    if (token.kind === "number") {
      this.next();
      return { kind: "value", value: Number(token.text), at };
    }
    if (token.kind === "symbol" && token.text === "-" && this.peek(1).kind === "number") {
      this.next();
      return { kind: "value", value: -Number(this.next().text), at };
    }
    if (token.kind === "string") {
      this.next();
      return { kind: "value", value: token.text, at };
    }

    if (token.kind === "word") {
      const upper = token.text.toUpperCase();
      if (upper === "TRUE" || upper === "FALSE") {
        this.next();
        return { kind: "value", value: upper === "TRUE", at };
      }
      if (upper === "NULL") {
        this.next();
        return { kind: "value", value: null, at };
      }
      // DATE '2026-01-31', TIMESTAMP '2026-01-31 10:00:00'
      if ((upper === "DATE" || upper === "TIMESTAMP") && this.peek(1).kind === "string") {
        this.next();
        return { kind: "value", value: date(this.next(), this), at };
      }

      if (this.peek(1).kind === "symbol" && this.peek(1).text === "(") {
        this.next();
        this.next();
        if ((FUNCTIONS as readonly string[]).includes(upper)) {
          const distinct = this.acceptKeyword("DISTINCT");
          let field: string | null = null;
          if (!this.acceptSymbol("*")) field = this.path();
          this.expectSymbol(")");
          if (field === null && upper !== "COUNT") this.fail(`${upper}(*) has no meaning: name a field`, token);
          if (distinct && (upper !== "COUNT" || field === null)) {
            this.fail("DISTINCT inside a function works only as COUNT(DISTINCT field)", token);
          }
          return { kind: "call", name: upper as FunctionName, field, distinct, at };
        }

        const argument = this.peek();
        if (argument.kind !== "string") this.fail(`${token.text}(…) takes a text in quotes`, argument);
        this.next();
        this.expectSymbol(")");
        if (upper === "OBJECTID" || upper === "OID") {
          if (!/^[0-9a-fA-F]{24}$/.test(argument.text)) this.fail("An ObjectId is 24 hexadecimal characters", argument);
          return { kind: "value", value: { $oid: argument.text.toLowerCase() }, at };
        }
        if (upper === "ISODATE" || upper === "DATE" || upper === "TIMESTAMP") {
          return { kind: "value", value: date(argument, this), at };
        }
        return this.fail(`${token.text}(…) is not something Taliaturi translates`, token);
      }
    }

    return { kind: "field", path: this.path(), at };
  }

  condition(): Condition {
    const items = [this.conjunction()];
    while (this.acceptKeyword("OR")) items.push(this.conjunction());
    return items.length === 1
      ? items[0]
      : { kind: "or", items: items.flatMap((item) => (item.kind === "or" ? item.items : [item])) };
  }

  private conjunction(): Condition {
    const items = [this.negation()];
    while (this.acceptKeyword("AND")) items.push(this.negation());
    return items.length === 1
      ? items[0]
      : { kind: "and", items: items.flatMap((item) => (item.kind === "and" ? item.items : [item])) };
  }

  private negation(): Condition {
    if (this.acceptKeyword("NOT")) return { kind: "not", item: this.negation() };
    if (this.acceptSymbol("(")) {
      const inner = this.condition();
      this.expectSymbol(")");
      return inner;
    }
    return this.predicate();
  }

  private predicate(): Condition {
    const expr = this.operand();

    if (this.acceptKeyword("IS")) {
      const negated = this.acceptKeyword("NOT");
      this.expectKeyword("NULL", "NULL after IS");
      return { kind: "null", expr, negated };
    }

    const negated = this.acceptKeyword("NOT");
    if (this.acceptKeyword("IN")) {
      this.expectSymbol("(");
      const values = [this.literal()];
      while (this.acceptSymbol(",")) values.push(this.literal());
      this.expectSymbol(")");
      return { kind: "in", expr, values, negated };
    }
    if (this.acceptKeyword("BETWEEN")) {
      const low = this.literal();
      this.expectKeyword("AND", "AND between the two values of BETWEEN");
      return { kind: "between", expr, low, high: this.literal(), negated };
    }
    if (this.isKeyword("LIKE") || this.isKeyword("ILIKE")) {
      const insensitive = this.next().text.toUpperCase() === "ILIKE";
      const pattern = this.next();
      if (pattern.kind !== "string") this.fail("LIKE takes a pattern in quotes, such as 'Ada%'", pattern);
      return { kind: "like", expr, pattern: pattern.text, insensitive, negated };
    }
    if (negated) this.fail(`Expected IN, BETWEEN or LIKE after NOT${this.near()}`);

    const token = this.peek();
    const op = token.kind === "symbol" ? COMPARISONS[token.text] : undefined;
    if (!op) return this.fail(`Expected a comparison, such as = 'paid'${this.near()}`);
    this.next();
    return { kind: "compare", op, left: expr, right: this.operand() };
  }

  statement(): Statement {
    let statement: Statement;
    if (this.acceptKeyword("SELECT")) statement = this.select();
    else if (this.acceptKeyword("UPDATE")) statement = this.update();
    else if (this.acceptKeyword("DELETE")) statement = this.remove();
    else if (this.acceptKeyword("INSERT")) statement = this.insert();
    else return this.fail("A statement starts with SELECT, UPDATE, DELETE or INSERT");

    this.acceptSymbol(";");
    if (this.peek().kind !== "end") this.fail(`Unexpected ${this.peek().text} here`);
    return statement;
  }

  private select(): Select {
    const distinct = this.acceptKeyword("DISTINCT");

    let items: SelectItem[] | "*" = "*";
    if (!this.acceptSymbol("*")) {
      items = [];
      do {
        const expr = this.operand();
        if (expr.kind === "value") this.fail("Select fields or functions such as COUNT(*), not values");
        items.push({ expr, alias: this.alias() });
      } while (this.acceptSymbol(","));
    }

    this.expectKeyword("FROM", "FROM and a collection");
    const from = this.table();

    const joins: Join[] = [];
    for (;;) {
      const at = this.peek().at;
      const left = this.acceptKeyword("LEFT");
      if (left) this.acceptKeyword("OUTER");
      const inner = !left && this.acceptKeyword("INNER");
      if (!this.acceptKeyword("JOIN")) {
        if (left || inner) this.fail(`Expected JOIN${this.near()}`);
        break;
      }
      const table = this.table();
      this.expectKeyword("ON", "ON and the fields that match");
      joins.push({ ...table, left, on: this.condition(), at });
    }

    const where = this.acceptKeyword("WHERE") ? this.condition() : null;

    const groupBy: Expr[] = [];
    if (this.acceptKeyword("GROUP", "BY")) {
      do groupBy.push({ kind: "field", at: this.peek().at, path: this.path() });
      while (this.acceptSymbol(","));
    }
    const having = this.acceptKeyword("HAVING") ? this.condition() : null;

    const orderBy: Select["orderBy"] = [];
    if (this.acceptKeyword("ORDER", "BY")) {
      do {
        const expr = this.operand();
        if (expr.kind === "value") this.fail("ORDER BY takes fields or functions, not values");
        const descending = this.acceptKeyword("DESC");
        if (!descending) this.acceptKeyword("ASC");
        orderBy.push({ expr, descending });
      } while (this.acceptSymbol(","));
    }

    let limit: number | null = null;
    let offset: number | null = null;
    if (this.acceptKeyword("LIMIT")) {
      limit = this.number("LIMIT");
      // LIMIT 20, 10 skips 20 and keeps 10, as in MySQL.
      if (this.acceptSymbol(",")) {
        offset = limit;
        limit = this.number("LIMIT");
      }
    }
    if (this.acceptKeyword("OFFSET")) offset = this.number("OFFSET");

    return { kind: "select", distinct, items, from, joins, where, groupBy, having, orderBy, limit, offset };
  }

  private update(): Statement {
    const table = this.path();
    this.expectKeyword("SET", "SET and the fields to change");
    const set: Assignment[] = [];
    do {
      const field = this.path();
      this.expectSymbol("=");
      const value = this.operand();
      if (value.kind === "call") this.fail("SET takes values or fields, not functions");
      if (value.kind === "value") {
        set.push({ field, kind: "value", value: value.value });
        continue;
      }
      const sign = this.isSymbol("+") ? 1 : this.isSymbol("-") ? -1 : 0;
      if (sign === 0) {
        set.push({ field, kind: "field", from: value.path });
        continue;
      }
      const operator = this.next();
      const amount = this.next();
      if (amount.kind !== "number") this.fail(`Expected a number after ${operator.text}`, amount);
      if (value.path !== field) this.fail(`Only the field itself can be increased: ${field} = ${field} + 1`, operator);
      set.push({ field, kind: "add", amount: sign * Number(amount.text) });
    } while (this.acceptSymbol(","));

    return { kind: "update", table, set, where: this.acceptKeyword("WHERE") ? this.condition() : null };
  }

  private remove(): Statement {
    this.expectKeyword("FROM", "FROM and a collection");
    const table = this.path();
    return { kind: "delete", table, where: this.acceptKeyword("WHERE") ? this.condition() : null };
  }

  private insert(): Statement {
    this.expectKeyword("INTO", "INTO and a collection");
    const table = this.path();
    if (!this.isSymbol("(")) this.fail("Name the fields in brackets: INSERT INTO people (name, age) VALUES (…)");
    this.expectSymbol("(");
    const columns = [this.path()];
    while (this.acceptSymbol(",")) columns.push(this.path());
    this.expectSymbol(")");
    this.expectKeyword("VALUES", "VALUES and the values");

    const rows: EJson[][] = [];
    do {
      const at = this.peek();
      this.expectSymbol("(");
      const row = [this.literal()];
      while (this.acceptSymbol(",")) row.push(this.literal());
      this.expectSymbol(")");
      if (row.length !== columns.length) {
        this.fail(`${row.length} values for ${columns.length} fields`, at);
      }
      rows.push(row);
    } while (this.acceptSymbol(","));

    return { kind: "insert", table, columns, rows };
  }
}

function date(token: Token, parser: Parser): EJson {
  // A date alone is midnight UTC, as MongoDB stores it; a time without a zone is UTC too.
  const text =
    /^\d{4}-\d{2}-\d{2}[ T]\d/.test(token.text) && !/(Z|[+-]\d{2}:?\d{2})$/.test(token.text)
      ? `${token.text.replace(" ", "T")}Z`
      : token.text;
  const millis = Date.parse(text);
  if (Number.isNaN(millis)) parser.fail(`${token.text} is not a date`, token);
  return { $date: { $numberLong: String(millis) } };
}

// ---------------------------------------------------------------------------------------------
// From SQL to MongoDB

const isObject = (value: EJson): value is EJsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const OPERATORS: Record<Comparison, string> = {
  "=": "$eq",
  "!=": "$ne",
  "<": "$lt",
  "<=": "$lte",
  ">": "$gt",
  ">=": "$gte",
};
const FLIPPED: Record<Comparison, Comparison> = { "=": "=", "!=": "!=", "<": ">", "<=": ">=", ">": "<", ">=": "<=" };

// LIKE 'Ada%' -> /^Ada.*$/
export function likePattern(pattern: string): string {
  let result = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "\\" && index + 1 < pattern.length) {
      index += 1;
      result += pattern[index].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    } else if (character === "%") {
      result += ".*";
    } else if (character === "_") {
      result += ".";
    } else {
      result += character.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
  }
  return `^${result}$`;
}

// How a field or function of the statement is named in the documents a stage works on.
type Resolve = (expr: Expr) => string;

// Fields and values of an AND kept in one object when they don't clash: { age: { $gt: 1, $lt: 5 } }.
function merge(filters: EJsonObject[]): EJsonObject {
  const result: EJsonObject = {};
  for (const filter of filters) {
    for (const [key, value] of Object.entries(filter)) {
      if (!(key in result)) {
        result[key] = value;
        continue;
      }
      const existing = result[key];
      const operators = (value: EJson) => isObject(value) && Object.keys(value).every((name) => name.startsWith("$"));
      if (
        !key.startsWith("$") &&
        operators(existing) &&
        operators(value) &&
        Object.keys(value as EJsonObject).every((name) => !(name in (existing as EJsonObject)))
      ) {
        result[key] = { ...(existing as EJsonObject), ...(value as EJsonObject) };
        continue;
      }
      return { $and: filters };
    }
  }
  return result;
}

function filterOf(condition: Condition, resolve: Resolve): EJsonObject {
  switch (condition.kind) {
    case "and":
      return merge(condition.items.map((item) => filterOf(item, resolve)));
    case "or":
      return { $or: condition.items.map((item) => filterOf(item, resolve)) };
    case "not":
      return { $nor: [filterOf(condition.item, resolve)] };
    case "null":
      return { [field(condition.expr, resolve)]: condition.negated ? { $ne: null } : null };
    case "in":
      return { [field(condition.expr, resolve)]: { [condition.negated ? "$nin" : "$in"]: condition.values } };
    case "between": {
      const path = field(condition.expr, resolve);
      return condition.negated
        ? { $or: [{ [path]: { $lt: condition.low } }, { [path]: { $gt: condition.high } }] }
        : { [path]: { $gte: condition.low, $lte: condition.high } };
    }
    case "like": {
      const regex = {
        $regularExpression: { pattern: likePattern(condition.pattern), options: condition.insensitive ? "i" : "" },
      };
      return { [field(condition.expr, resolve)]: condition.negated ? { $not: regex } : regex };
    }
    case "compare": {
      const { left, right } = condition;
      if (left.kind !== "value" && right.kind !== "value") {
        return { $expr: { [OPERATORS[condition.op]]: [`$${resolve(left)}`, `$${resolve(right)}`] } };
      }
      if (left.kind === "value" && right.kind === "value") {
        throw new SqlError("Compare a field with a value, not two values", left.at);
      }
      const [subject, value, op] =
        left.kind === "value"
          ? [right, left.value, FLIPPED[condition.op]]
          : [left, (right as { value: EJson }).value, condition.op];
      const path = resolve(subject);
      return { [path]: op === "=" ? value : { [OPERATORS[op]]: value } };
    }
  }
}

function field(expr: Expr, resolve: Resolve): string {
  if (expr.kind === "value") throw new SqlError("Expected a field here, not a value", expr.at);
  return resolve(expr);
}

// The fields a condition reads, as the statement writes them.
function fieldsOf(condition: Condition): Expr[] {
  switch (condition.kind) {
    case "and":
    case "or":
      return condition.items.flatMap(fieldsOf);
    case "not":
      return fieldsOf(condition.item);
    case "compare":
      return [condition.left, condition.right].filter((expr) => expr.kind !== "value");
    default:
      return [condition.expr];
  }
}

const callKey = (call: Extract<Expr, { kind: "call" }>) =>
  `${call.name}(${call.distinct ? "DISTINCT " : ""}${call.field ?? "*"})`;

const callName = (call: Extract<Expr, { kind: "call" }>) =>
  call.field === null
    ? "count"
    : `${call.name.toLowerCase()}${call.distinct ? "_distinct" : ""}_${call.field.replace(/\./g, "_")}`;

function accumulator(call: Extract<Expr, { kind: "call" }>, path: string | null): EJson {
  const value = `$${path}`;
  switch (call.name) {
    case "COUNT":
      if (path === null) return { $sum: 1 };
      if (call.distinct) return { $addToSet: value };
      return { $sum: { $cond: [{ $eq: [{ $ifNull: [value, null] }, null] }, 0, 1] } };
    case "SUM":
      return { $sum: value };
    case "AVG":
      return { $avg: value };
    case "MIN":
      return { $min: value };
    case "MAX":
      return { $max: value };
  }
}

const unique = (taken: Set<string>, wanted: string) => {
  let name = wanted;
  for (let suffix = 2; taken.has(name); suffix += 1) name = `${wanted}_${suffix}`;
  taken.add(name);
  return name;
};

interface Translated {
  collection: string;
  method: string;
  args: EJson[];
  chain: { method: string; args: EJson[] }[];
}

function translateSelect(select: Select): Translated {
  const mainNames = new Set([select.from.name, select.from.alias].filter((name): name is string => !!name));
  const joinNames = new Map(select.joins.map((join) => [join.alias ?? join.name, join]));

  // o.total -> total; c.name stays c.name, where $lookup puts the customer.
  const path = (written: string) => {
    const [first, ...rest] = written.split(".");
    if (rest.length > 0 && mainNames.has(first) && !joinNames.has(first)) return rest.join(".");
    return written;
  };
  const isJoined = (resolved: string) =>
    [...joinNames.keys()].some((name) => resolved === name || resolved.startsWith(`${name}.`));
  // The name a joined field is shown under, as SQL names a column after the field alone: c.city -> city.
  const columnName = (resolved: string) => {
    const join = [...joinNames.keys()].find((name) => resolved.startsWith(`${name}.`));
    return join ? resolved.slice(join.length + 1) : resolved;
  };

  const resolveSource: Resolve = (expr) => {
    if (expr.kind === "call") {
      throw new SqlError(`${callKey(expr)} goes in HAVING, after GROUP BY, not in WHERE`, expr.at);
    }
    if (expr.kind === "value") throw new SqlError("Expected a field here, not a value", expr.at);
    return path(expr.path);
  };

  // Stages that bring in the joined collections, with the conditions they need around them.
  const lookups: EJsonObject[] = [];
  for (const [index, join] of select.joins.entries()) {
    const name = join.alias ?? join.name;
    const on = join.on;
    if (on.kind !== "compare" || on.op !== "=" || on.left.kind !== "field" || on.right.kind !== "field") {
      throw new SqlError("A JOIN matches two fields with =: ON o.customerId = c._id", join.at);
    }
    const sides = [path(on.left.path), path(on.right.path)];
    const foreign = sides.find((side) => side.startsWith(`${name}.`));
    const local = sides.find((side) => side !== foreign);
    const earlier = [...joinNames.keys()].slice(0, index);
    if (!foreign || !local || (isJoined(local) && !earlier.some((other) => local.startsWith(`${other}.`)))) {
      throw new SqlError(`ON compares a field of ${name} with a field of the collections before it`, join.at);
    }
    lookups.push({
      $lookup: { from: join.name, localField: local, foreignField: foreign.slice(name.length + 1), as: name },
    });
    lookups.push({ $unwind: join.left ? { path: `$${name}`, preserveNullAndEmptyArrays: true } : `$${name}` });
  }

  // The conditions on the collection itself run before the joins, the others after.
  const conditions = select.where ? (select.where.kind === "and" ? select.where.items : [select.where]) : [];
  const touchesJoined = (condition: Condition) =>
    fieldsOf(condition).some((expr) => expr.kind === "field" && isJoined(path(expr.path)));
  const before = conditions.filter((condition) => !touchesJoined(condition));
  const after = conditions.filter(touchesJoined);
  const match = (items: Condition[]): EJsonObject[] =>
    items.length === 0
      ? []
      : [{ $match: filterOf(items.length === 1 ? items[0] : { kind: "and", items }, resolveSource) }];

  const items = select.items;
  const calls = (items === "*" ? [] : items).some((item) => item.expr.kind === "call");
  const grouped = select.groupBy.length > 0 || calls || (select.distinct && items !== "*");

  if (!grouped) {
    if (select.distinct) throw new SqlError("SELECT DISTINCT * has no meaning here: name the fields", 0);
    if (select.having) throw new SqlError("HAVING works with GROUP BY", 0);

    const aliases = new Map(
      (items === "*" ? [] : items).flatMap((item) =>
        item.alias && item.expr.kind === "field" ? [[item.alias, path(item.expr.path)] as const] : [],
      ),
    );
    const sort: EJsonObject = {};
    for (const order of select.orderBy) {
      if (order.expr.kind !== "field") throw new SqlError("Functions in ORDER BY need GROUP BY", order.expr.at);
      const key = aliases.get(order.expr.path) ?? path(order.expr.path);
      sort[key] = order.descending ? -1 : 1;
    }

    let projection: EJsonObject | null = null;
    let renamed = false;
    if (items !== "*") {
      const names = new Set<string>();
      const fields = items.map((item) => {
        const source = resolveSource(item.expr);
        return { source, name: unique(names, item.alias ?? columnName(source)) };
      });
      projection = {};
      if (!fields.some(({ source, name }) => !name && (source === "_id" || source.startsWith("_id.")))) {
        projection._id = 0;
      }
      for (const { source, name } of fields) {
        if (name && name !== source) {
          renamed = true;
          projection[name] = `$${source}`;
        } else {
          projection[source] = 1;
        }
      }
    }

    const filterStages = [...match(before), ...lookups, ...match(after)];
    if (select.joins.length === 0 && !renamed) {
      const filter = before.length > 0 ? (filterStages[0].$match as EJsonObject) : {};
      const chain: Translated["chain"] = [];
      if (Object.keys(sort).length > 0) chain.push({ method: "sort", args: [sort] });
      if (select.offset !== null) chain.push({ method: "skip", args: [select.offset] });
      if (select.limit !== null) chain.push({ method: "limit", args: [select.limit] });
      return {
        collection: select.from.name,
        method: "find",
        args: projection ? [filter, projection] : [filter],
        chain,
      };
    }

    const stages = [...filterStages];
    if (Object.keys(sort).length > 0) stages.push({ $sort: sort });
    if (select.offset !== null) stages.push({ $skip: select.offset });
    if (select.limit !== null) stages.push({ $limit: select.limit });
    if (projection) stages.push({ $project: projection });
    return { collection: select.from.name, method: "aggregate", args: [stages], chain: [] };
  }

  // Grouped: one document per group, with the group's fields and the functions' results.
  if (items === "*") throw new SqlError("SELECT * can't be grouped: name the fields and functions", 0);

  // SELECT DISTINCT a, b groups by its fields.
  const groupFields =
    select.groupBy.length > 0
      ? select.groupBy.map((expr) => resolveSource(expr))
      : calls
        ? []
        : items.map((item) => resolveSource(item.expr));
  const taken = new Set<string>();
  const outputs = new Map<string, string>(); // what the statement writes -> its name in the results
  const hidden: string[] = [];
  const project: EJsonObject = { _id: 0 };
  const group: EJsonObject = { _id: null };

  for (const item of items) {
    if (item.expr.kind === "field" && !groupFields.includes(resolveSource(item.expr))) {
      const written = item.expr.path;
      throw new SqlError(
        `${written} is neither in GROUP BY nor inside a function such as MAX(${written})`,
        item.expr.at,
      );
    }
  }

  if (groupFields.length > 0) {
    const keys: EJsonObject = {};
    const keyNames = new Set<string>();
    for (const source of groupFields) {
      if (outputs.has(`field:${source}`)) continue;
      const key = unique(keyNames, source.replace(/\./g, "_"));
      keys[key] = `$${source}`;
      const item = items.find(
        (candidate) => candidate.expr.kind === "field" && resolveSource(candidate.expr) === source,
      );
      const name = unique(taken, item?.alias ?? columnName(source));
      if (!item) hidden.push(name);
      outputs.set(`field:${source}`, name);
      project[name] = `$_id.${key}`;
    }
    group._id = keys;
  }

  const allCalls = [
    ...items.map((item) => ({ expr: item.expr, alias: item.alias })),
    ...(select.having ? fieldsOf(select.having) : []).map((expr) => ({ expr, alias: null })),
    ...select.orderBy.map((order) => ({ expr: order.expr, alias: null })),
  ];
  for (const { expr, alias } of allCalls) {
    if (expr.kind !== "call" || outputs.has(callKey(expr))) continue;
    const internal = `a${outputs.size}`;
    const source = expr.field === null ? null : resolveSource({ kind: "field", path: expr.field, at: expr.at });
    group[internal] = accumulator(expr, source);
    const shown = items.some((item) => item.expr === expr);
    const name = unique(taken, alias ?? (shown ? callName(expr) : `_${callName(expr)}`));
    if (!shown) hidden.push(name);
    outputs.set(callKey(expr), name);
    project[name] =
      expr.name === "COUNT" && expr.distinct
        ? { $size: { $filter: { input: `$${internal}`, cond: { $ne: ["$$this", null] } } } }
        : `$${internal}`;
  }

  // After grouping, fields and functions are named as in the results.
  const aliases = new Map(items.flatMap((item) => (item.alias ? [[item.alias, item.expr] as const] : [])));
  const resolveGrouped: Resolve = (expr) => {
    if (expr.kind === "field" && aliases.has(expr.path) && !outputs.has(`field:${path(expr.path)}`)) {
      expr = aliases.get(expr.path)!;
    }
    if (expr.kind === "call") return outputs.get(callKey(expr))!;
    if (expr.kind === "field") {
      const name = outputs.get(`field:${path(expr.path)}`);
      if (name) return name;
      throw new SqlError(
        `${expr.path} is not in GROUP BY: after grouping only its fields and functions remain`,
        expr.at,
      );
    }
    throw new SqlError("Expected a field here, not a value", expr.at);
  };

  const stages: EJsonObject[] = [
    ...match(before),
    ...lookups,
    ...match(after),
    { $group: group },
    { $project: project },
  ];
  if (select.having) stages.push({ $match: filterOf(select.having, resolveGrouped) });
  if (select.orderBy.length > 0) {
    const sort: EJsonObject = {};
    for (const order of select.orderBy) sort[resolveGrouped(order.expr)] = order.descending ? -1 : 1;
    stages.push({ $sort: sort });
  }
  if (select.offset !== null) stages.push({ $skip: select.offset });
  if (select.limit !== null) stages.push({ $limit: select.limit });
  if (hidden.length > 0) stages.push({ $unset: hidden.length === 1 ? hidden[0] : hidden });

  return { collection: select.from.name, method: "aggregate", args: [stages], chain: [] };
}

// { "address.city": "Rome" } as the document { address: { city: "Rome" } }.
function nested(columns: string[], row: EJson[]): EJsonObject {
  const document: EJsonObject = {};
  columns.forEach((column, index) => {
    const parts = column.split(".");
    let target = document;
    for (const part of parts.slice(0, -1)) {
      if (!isObject(target[part] ?? null)) target[part] = {};
      target = target[part] as EJsonObject;
    }
    target[parts[parts.length - 1]] = row[index];
  });
  return document;
}

function translate(statement: Statement): Translated {
  const plain: Resolve = (expr) => {
    if (expr.kind === "call") throw new SqlError(`${callKey(expr)} can only be used in a SELECT`, expr.at);
    if (expr.kind === "value") throw new SqlError("Expected a field here, not a value", expr.at);
    return expr.path;
  };
  const where = (condition: Condition | null) => (condition ? filterOf(condition, plain) : {});

  switch (statement.kind) {
    case "select":
      return translateSelect(statement);
    case "delete":
      return { collection: statement.table, method: "deleteMany", args: [where(statement.where)], chain: [] };
    case "insert": {
      const documents = statement.rows.map((row) => nested(statement.columns, row));
      return documents.length === 1
        ? { collection: statement.table, method: "insertOne", args: [documents[0]], chain: [] }
        : { collection: statement.table, method: "insertMany", args: [documents], chain: [] };
    }
    case "update": {
      let update: EJson;
      // Copying one field into another needs an update written as a pipeline.
      if (statement.set.some((assignment) => assignment.kind === "field")) {
        const set: EJsonObject = {};
        for (const assignment of statement.set) {
          set[assignment.field] =
            assignment.kind === "value"
              ? { $literal: assignment.value }
              : assignment.kind === "field"
                ? `$${assignment.from}`
                : { $add: [`$${assignment.field}`, assignment.amount] };
        }
        update = [{ $set: set }];
      } else {
        const set: EJsonObject = {};
        const inc: EJsonObject = {};
        for (const assignment of statement.set) {
          if (assignment.kind === "value") set[assignment.field] = assignment.value;
          if (assignment.kind === "add") inc[assignment.field] = assignment.amount;
        }
        update = {
          ...(Object.keys(set).length > 0 ? { $set: set } : {}),
          ...(Object.keys(inc).length > 0 ? { $inc: inc } : {}),
        };
      }
      return { collection: statement.table, method: "updateMany", args: [where(statement.where), update], chain: [] };
    }
  }
}

const collectionText = (name: string) =>
  /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(name) ? `db.${name}` : `db.getCollection(${JSON.stringify(name)})`;

export interface SqlTranslation {
  // The statement in the syntax of mongosh, as it runs.
  text: string;
  statement: ShellStatement;
}

// Translates one SQL statement; throws a SqlError saying where it goes wrong.
export function translateSql(sql: string): SqlTranslation {
  const parsed = new Parser(tokenize(sql)).statement();
  const { collection, method, args, chain } = translate(parsed);

  const call = (name: string, values: EJson[]) => `.${name}(${values.map((value) => formatShell(value)).join(", ")})`;
  const text =
    collectionText(collection) + call(method, args) + chain.map((link) => call(link.method, link.args)).join("");
  return { text, statement: parseStatement(text) };
}

// Where the SQL goes wrong, as line and column.
export function sqlErrorMessage(error: unknown, sql: string): string {
  if (!(error instanceof SqlError)) return error instanceof Error ? error.message : String(error);
  const before = sql.slice(0, error.at).split("\n");
  return `${error.message} (line ${before.length}, column ${before[before.length - 1].length + 1})`;
}

// ---------------------------------------------------------------------------------------------
// The editor

// The statements of a script: a semicolon or an empty line ends one.
export function splitSql(script: string): StatementSpan[] {
  const spans: StatementSpan[] = [];
  let start = 0;
  let index = 0;

  const close = (end: number) => {
    const text = script.slice(start, end);
    const trimmed = text.trim();
    // A statement that is only comments is no statement.
    if (trimmed && trimmed.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim()) {
      const leading = text.length - text.trimStart().length;
      spans.push({ text: trimmed, start: start + leading, end: start + leading + trimmed.length });
    }
    start = end + 1;
  };

  while (index < script.length) {
    const character = script[index];
    if (character === "'" || character === '"' || character === "`") {
      const end = script.indexOf(character, index + 1);
      index = end < 0 ? script.length : end + 1;
      continue;
    }
    if (script.startsWith("--", index)) {
      const end = script.indexOf("\n", index);
      index = end < 0 ? script.length : end;
      continue;
    }
    if (script.startsWith("/*", index)) {
      const end = script.indexOf("*/", index + 2);
      index = end < 0 ? script.length : end + 2;
      continue;
    }
    if (character === ";") close(index);
    else if (character === "\n" && /^[ \t\r]*\n/.test(script.slice(index + 1))) close(index);
    index += 1;
  }

  close(script.length);
  return spans;
}

// The collection a SQL statement works on: after FROM, UPDATE or INTO.
export function sqlCollection(statement: string): string | null {
  const match = /\b(?:FROM|UPDATE|INTO)\s+("[^"]+"|`[^`]+`|[\w$.]+)/i.exec(statement);
  return match ? match[1].replace(/^["`]|["`]$/g, "") : null;
}

const KEYWORDS = [
  "SELECT",
  "DISTINCT",
  "FROM",
  "WHERE",
  "GROUP BY",
  "HAVING",
  "ORDER BY",
  "LIMIT",
  "OFFSET",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS NULL",
  "IS NOT NULL",
  "LIKE",
  "ILIKE",
  "BETWEEN",
  "AS",
  "JOIN",
  "LEFT JOIN",
  "ON",
  "ASC",
  "DESC",
  "COUNT(*)",
  "SUM(",
  "AVG(",
  "MIN(",
  "MAX(",
  "UPDATE",
  "SET",
  "DELETE FROM",
  "INSERT INTO",
  "VALUES",
];

// Collections after FROM, JOIN, UPDATE and INTO; elsewhere the fields of the collection and SQL words.
export function sqlCompletions(
  script: string,
  cursor: number,
  context: { collections: string[]; fieldsOf: (collection: string) => string[] },
  statement: string,
): { from: number; items: Completion[] } | null {
  const before = script.slice(0, cursor);
  const word = /[\w$.]*$/.exec(before)?.[0] ?? "";
  if (!word) return null;

  const from = cursor - word.length;
  const startsWith = (candidate: string) =>
    candidate.toLowerCase().startsWith(word.toLowerCase()) && candidate.toLowerCase() !== word.toLowerCase();

  if (/\b(FROM|JOIN|UPDATE|INTO)\s+$/i.test(before.slice(0, from))) {
    return {
      from,
      items: context.collections
        .filter(startsWith)
        .map((name) => ({ label: name, insert: name, detail: "collection" })),
    };
  }

  const collection = sqlCollection(statement);
  const fields = collection ? context.fieldsOf(collection) : [];
  return {
    from,
    items: [
      ...fields.filter(startsWith).map((name) => ({ label: name, insert: name, detail: "field" })),
      ...(word.includes(".")
        ? []
        : KEYWORDS.filter(startsWith).map((keyword) => ({ label: keyword, insert: keyword, detail: "SQL" }))),
    ],
  };
}
