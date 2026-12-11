import { describe, expect, it } from "vitest";
import { parseStatement } from "../../lib/shellSyntax";
import { completions, isWrite, remember, splitStatements, statementAt } from "./shell";

const context = {
  collections: ["orders", "order_lines", "people"],
  databases: ["shop", "crm"],
  fieldsOf: (collection: string) => (collection === "orders" ? ["status", "total", "customer.name"] : []),
};

const labels = (script: string, cursor = script.length) =>
  completions(script, cursor, context)?.items.map((item) => item.label);

describe("shell statements", () => {
  it("are read as mongosh writes them", () => {
    expect(parseStatement('db.orders.find({ status: "paid" }, { _id: 0 }).sort({ total: -1 }).limit(5);')).toEqual({
      target: "collection",
      collection: "orders",
      method: "find",
      args: [{ status: "paid" }, { _id: 0 }],
      chain: [
        { method: "sort", args: [{ total: -1 }] },
        { method: "limit", args: [5] },
      ],
    });
    expect(parseStatement("db.audit.log.countDocuments()")).toMatchObject({
      collection: "audit.log",
      method: "countDocuments",
    });
    expect(parseStatement('db["my-orders"].deleteMany({})')).toMatchObject({
      collection: "my-orders",
      method: "deleteMany",
    });
    expect(parseStatement('db.getCollection("x y").find()')).toMatchObject({ collection: "x y", method: "find" });
    expect(parseStatement("db.runCommand({ ping: 1 })")).toEqual({
      target: "database",
      method: "runCommand",
      args: [{ ping: 1 }],
    });
    expect(parseStatement("show dbs")).toEqual({ target: "databases" });
    expect(parseStatement("show collections")).toEqual({ target: "database", method: "getCollectionNames", args: [] });
    expect(parseStatement("use crm")).toEqual({ use: "crm" });
  });

  it("say what is wrong with them", () => {
    expect(() => parseStatement("orders.find()")).toThrow("A statement starts with db., show or use");
    expect(() => parseStatement("db.orders")).toThrow("Call a method");
    expect(() => parseStatement("db.orders.find({ a: 1 )")).toThrow("Expected }");
    expect(() => parseStatement("show users")).toThrow("show users is not something");
  });

  it("are split where they end, and found under the cursor", () => {
    const script =
      'db.orders.find({\n  status: "paid"\n})\n  .limit(2)\n// a note\ndb.people.countDocuments(); db.x.drop()\n\n';
    const spans = splitStatements(script);

    expect(spans.map((span) => span.text)).toEqual([
      'db.orders.find({\n  status: "paid"\n})\n  .limit(2)',
      "db.people.countDocuments()",
      "db.x.drop()",
    ]);
    expect(statementAt(script, script.indexOf("paid"))?.text).toContain(".limit(2)");
    expect(statementAt(script, script.indexOf("drop"))?.text).toBe("db.x.drop()");
    expect(statementAt(script, script.length)?.text).toBe("db.x.drop()");
    expect(splitStatements("db.a.find({ note: 'x;y' })").length).toBe(1);
  });

  it("are told apart as reads or writes", () => {
    expect(isWrite(parseStatement("db.orders.find()"))).toBe(false);
    expect(isWrite(parseStatement("db.orders.aggregate([{ $match: {} }])"))).toBe(false);
    expect(isWrite(parseStatement('db.orders.aggregate([{ $out: "x" }])'))).toBe(true);
    expect(isWrite(parseStatement("db.orders.updateMany({}, { $set: { a: 1 } })"))).toBe(true);
    expect(isWrite(parseStatement("db.runCommand({ ping: 1 })"))).toBe(false);
    expect(isWrite(parseStatement('db.runCommand({ drop: "orders" })'))).toBe(true);
    expect(isWrite(parseStatement("db.dropDatabase()"))).toBe(true);
    expect(isWrite(parseStatement("show dbs"))).toBe(false);
  });
});

describe("shell completions", () => {
  it("offer collections and methods after db.", () => {
    expect(labels("db.ord")).toEqual(["orders", "order_lines"]);
    expect(labels("db.")?.slice(0, 3)).toEqual(["orders", "order_lines", "people"]);
    expect(labels("db.orders.upd")).toEqual(["updateOne", "updateMany"]);
    expect(labels("db.orders.find({}).so")).toEqual(["sort"]);
  });

  it("offer fields where a key goes, and operators after $", () => {
    expect(labels("db.orders.find({ st")).toEqual(["status"]);
    expect(labels("db.orders.find({ total: { $g")).toEqual(["$gt", "$gte", "$group"]);
    expect(labels("db.orders.updateMany({}, { $s")).toEqual(expect.arrayContaining(["$set", "$setOnInsert", "$sum"]));
    expect(labels('db.orders.find({ status: "pa')).toBeUndefined();
  });

  it("offer databases after use, and what show shows", () => {
    expect(labels("use c")).toEqual(["crm"]);
    expect(labels("show ")).toEqual(["dbs", "collections"]);
  });

  it("remember the statements run, newest first", () => {
    expect(remember(["a", "b", "c"], "b")).toEqual(["b", "a", "c"]);
    expect(remember(["a", "b"], "c", 2)).toEqual(["c", "a"]);
  });
});
