import { describe, expect, it } from "vitest";
import { parseStatement } from "../../lib/shellSyntax";
import { generateCode, queryOfStatement, toValue, type CodeQuery } from "./codegen";

const find: CodeQuery = {
  kind: "find",
  database: "shop",
  collection: "orders",
  filter: {
    status: "paid",
    total: { $gte: { $numberDouble: "10.5" } },
    _id: { $oid: "65a000000000000000000001" },
    at: { $lt: { $date: { $numberLong: "1769817600000" } } },
  },
  projection: { _id: 0, total: 1 },
  sort: { total: -1 },
  skip: 5,
  limit: 10,
};

const aggregate: CodeQuery = {
  kind: "aggregate",
  database: "shop",
  collection: "orders",
  pipeline: [{ $match: { n: { $numberLong: "5000000000" } } }, { $group: { _id: "$status", n: { $sum: 1 } } }],
};

describe("code generation", () => {
  it("reads Extended JSON into typed values", () => {
    expect(toValue({ $numberInt: "5" })).toEqual({ t: "int", v: "5" });
    expect(toValue(5_000_000_000)).toEqual({ t: "long", v: "5000000000" });
    expect(toValue(1.5)).toEqual({ t: "double", v: "1.5" });
    expect(toValue({ $date: "2026-01-31T00:00:00Z" })).toEqual({ t: "date", millis: 1769817600000 });
    expect(toValue({ $uuid: "00000000-0000-0000-0000-0000000000ff" })).toEqual({
      t: "binary",
      base64: "AAAAAAAAAAAAAAAAAAAA/w==",
      subType: 4,
    });
    expect(toValue({ $oid: "x", other: 1 })).toMatchObject({ t: "object" });
  });

  it("writes Node.js", () => {
    expect(generateCode(find, "node", false)).toBe(
      [
        "const filter = {",
        '  status: "paid",',
        "  total: { $gte: 10.5 },",
        '  _id: new ObjectId("65a000000000000000000001"),',
        '  at: { $lt: new Date("2026-01-31T00:00:00.000Z") }',
        "};",
        "const projection = { _id: 0, total: 1 };",
        "const documents = await collection.find(filter, { projection }).sort({ total: -1 }).skip(5).limit(10).toArray();",
      ].join("\n"),
    );
    const program = generateCode(aggregate, "node", true);
    expect(program).toContain('const { MongoClient, Long } = require("mongodb");');
    expect(program).toContain('{ $match: { n: Long.fromString("5000000000") } }');
    expect(program).toContain('client.db("shop").collection("orders")');
    expect(program).toContain("process.env.MONGODB_URI");
  });

  it("writes Python", () => {
    const program = generateCode(find, "python", true);
    expect(program).toContain("from datetime import datetime, timezone");
    expect(program).toContain("from bson import ObjectId");
    expect(program).toContain('"at": {"$lt": datetime(2026, 1, 31, 0, 0, 0, tzinfo=timezone.utc)}');
    expect(program).toContain(
      'documents = list(collection.find(query, projection).sort([("total", -1)]).skip(5).limit(10))',
    );
    expect(generateCode(aggregate, "python", false)).toContain('{"$match": {"n": Int64(5000000000)}}');
    expect(generateCode({ ...find, filter: { ok: true, none: null, x: 2.0 } }, "python", false)).toContain(
      'query = {"ok": True, "none": None, "x": 2}',
    );
  });

  it("writes Java", () => {
    const program = generateCode(find, "java", true);
    expect(program).toContain("import org.bson.types.ObjectId;");
    expect(program).toContain('new Document("status", "paid")');
    expect(program).toContain('.append("total", new Document("$gte", 10.5))');
    expect(program).toContain('Date.from(Instant.parse("2026-01-31T00:00:00.000Z"))');
    expect(program).toContain('.sort(new Document("total", -1))');
    expect(generateCode(aggregate, "java", false)).toContain('new Document("$match", new Document("n", 5000000000L))');
  });

  it("writes C#", () => {
    const program = generateCode(find, "csharp", true);
    expect(program).toContain('GetCollection<BsonDocument>("orders")');
    expect(program).toContain("new DateTime(2026, 1, 31, 0, 0, 0, 0, DateTimeKind.Utc)");
    expect(program).toContain(
      "collection.Find(filter).Project<BsonDocument>(projection).Sort(sort).Skip(5).Limit(10).ToList()",
    );
    expect(generateCode(aggregate, "csharp", false)).toContain("var pipeline = new[]\n{");
    expect(generateCode({ ...find, filter: {} }, "csharp", false)).toContain("var filter = new BsonDocument();");
  });

  it("reads find() and aggregate() of the shell", () => {
    expect(queryOfStatement(parseStatement("db.orders.find({ a: 1 }).sort({ b: -1 }).limit(3)"), "shop")).toEqual({
      kind: "find",
      database: "shop",
      collection: "orders",
      filter: { a: 1 },
      projection: null,
      sort: { b: -1 },
      skip: null,
      limit: 3,
    });
    expect(queryOfStatement(parseStatement("db.orders.aggregate([{ $count: 'n' }])"), "shop")).toMatchObject({
      kind: "aggregate",
      pipeline: [{ $count: "n" }],
    });
    expect(queryOfStatement(parseStatement("db.orders.find().count()"), "shop")).toBeNull();
    expect(queryOfStatement(parseStatement("db.orders.deleteMany({})"), "shop")).toBeNull();
    expect(queryOfStatement(parseStatement("show dbs"), "shop")).toBeNull();
  });
});
