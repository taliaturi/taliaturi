import { describe, expect, it } from "vitest";
import { likePattern, splitSql, sqlCollection, sqlCompletions, sqlErrorMessage, translateSql } from "./sql";

const text = (sql: string) => translateSql(sql).text.replace(/\s+/g, " ");

describe("SQL", () => {
  it("translates simple queries into find()", () => {
    expect(text("SELECT * FROM orders")).toBe("db.orders.find({})");
    expect(text("select name, age from people where age >= 18 and status = 'active' order by age desc limit 10")).toBe(
      'db.people.find({ age: { $gte: 18 }, status: "active" }, { _id: 0, name: 1, age: 1 }).sort({ age: -1 }).limit(10)',
    );
    expect(text("SELECT _id, total FROM orders LIMIT 20, 10")).toBe(
      "db.orders.find({}, { _id: 1, total: 1 }).skip(20).limit(10)",
    );
    expect(text('SELECT * FROM "order items" WHERE `unit price` > 5 OFFSET 3')).toBe(
      'db.getCollection("order items").find({ "unit price": { $gt: 5 } }).skip(3)',
    );
  });

  it("translates conditions", () => {
    const filter = (where: string) => translateSql(`SELECT * FROM t WHERE ${where}`).statement;
    const args = (where: string) => {
      const statement = filter(where);
      return "args" in statement ? statement.args[0] : null;
    };

    expect(args("a = 1 OR b <> 'x'")).toEqual({ $or: [{ a: 1 }, { b: { $ne: "x" } }] });
    expect(args("age > 1 AND age < 5")).toEqual({ age: { $gt: 1, $lt: 5 } });
    expect(args("age > 1 AND age > 5")).toEqual({ $and: [{ age: { $gt: 1 } }, { age: { $gt: 5 } }] });
    expect(args("10 < age")).toEqual({ age: { $gt: 10 } });
    expect(args("status IN ('a', 'b') AND kind NOT IN (1)")).toEqual({
      status: { $in: ["a", "b"] },
      kind: { $nin: [1] },
    });
    expect(args("total BETWEEN 10 AND 20")).toEqual({ total: { $gte: 10, $lte: 20 } });
    expect(args("total NOT BETWEEN 10 AND 20")).toEqual({ $or: [{ total: { $lt: 10 } }, { total: { $gt: 20 } }] });
    expect(args("name LIKE 'Ad_%'")).toEqual({ name: { $regularExpression: { pattern: "^Ad..*$", options: "" } } });
    expect(args("name NOT ILIKE '%.com'")).toEqual({
      name: { $not: { $regularExpression: { pattern: "^.*\\.com$", options: "i" } } },
    });
    expect(args("deleted IS NULL AND email IS NOT NULL")).toEqual({ deleted: null, email: { $ne: null } });
    expect(args("NOT (a = 1 OR b = 2)")).toEqual({ $nor: [{ $or: [{ a: 1 }, { b: 2 }] }] });
    expect(args("shipped > ordered")).toEqual({ $expr: { $gt: ["$shipped", "$ordered"] } });
    expect(args("address.city = 'Rome' AND active = TRUE AND x = -2.5")).toEqual({
      "address.city": "Rome",
      active: true,
      x: -2.5,
    });
    expect(args("_id = ObjectId('65A000000000000000000001')")).toEqual({ _id: { $oid: "65a000000000000000000001" } });
    expect(args("at >= DATE '2026-01-31' AND at < TIMESTAMP '2026-02-01 10:00:00'")).toEqual({
      at: { $gte: { $date: { $numberLong: "1769817600000" } }, $lt: { $date: { $numberLong: "1769940000000" } } },
    });
    expect(args("name = 'it''s'")).toEqual({ name: "it's" });
  });

  it("uses a pipeline for names given with AS", () => {
    expect(text("SELECT name AS who, total FROM orders WHERE total > 1 ORDER BY who")).toBe(
      'db.orders.aggregate([ { $match: { total: { $gt: 1 } } }, { $sort: { name: 1 } }, { $project: { _id: 0, who: "$name", total: 1 } } ])',
    );
  });

  it("groups with functions, HAVING and ORDER BY on them", () => {
    const { statement } = translateSql(
      "SELECT status, COUNT(*) AS n, SUM(total), AVG(total) avg FROM orders WHERE year = 2026 GROUP BY status HAVING COUNT(*) > 5 ORDER BY n DESC LIMIT 3",
    );
    expect("args" in statement && statement.args[0]).toEqual([
      { $match: { year: 2026 } },
      { $group: { _id: { status: "$status" }, a1: { $sum: 1 }, a2: { $sum: "$total" }, a3: { $avg: "$total" } } },
      { $project: { _id: 0, status: "$_id.status", n: "$a1", sum_total: "$a2", avg: "$a3" } },
      { $match: { n: { $gt: 5 } } },
      { $sort: { n: -1 } },
      { $limit: 3 },
    ]);
  });

  it("counts, distinct values and hidden helpers", () => {
    const pipeline = (sql: string) => {
      const { statement } = translateSql(sql);
      return "args" in statement ? statement.args[0] : null;
    };

    expect(pipeline("SELECT COUNT(*) FROM orders")).toEqual([
      { $group: { _id: null, a0: { $sum: 1 } } },
      { $project: { _id: 0, count: "$a0" } },
    ]);
    expect(pipeline("SELECT DISTINCT address.city FROM people")).toEqual([
      { $group: { _id: { address_city: "$address.city" } } },
      { $project: { _id: 0, "address.city": "$_id.address_city" } },
    ]);
    expect(pipeline("SELECT country, COUNT(DISTINCT city), COUNT(email) FROM people GROUP BY country")).toEqual([
      {
        $group: {
          _id: { country: "$country" },
          a1: { $addToSet: "$city" },
          a2: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$email", null] }, null] }, 0, 1] } },
        },
      },
      {
        $project: {
          _id: 0,
          country: "$_id.country",
          count_distinct_city: { $size: { $filter: { input: "$a1", cond: { $ne: ["$$this", null] } } } },
          count_email: "$a2",
        },
      },
    ]);
    // A group field or function used only to filter or sort is removed at the end.
    expect(pipeline("SELECT MAX(total) FROM orders GROUP BY status ORDER BY MIN(total)")).toEqual([
      { $group: { _id: { status: "$status" }, a1: { $max: "$total" }, a2: { $min: "$total" } } },
      { $project: { _id: 0, status: "$_id.status", max_total: "$a1", _min_total: "$a2" } },
      { $sort: { _min_total: 1 } },
      { $unset: ["status", "_min_total"] },
    ]);
  });

  it("joins with $lookup", () => {
    const pipelineOf = (sql: string) => {
      const { statement } = translateSql(sql);
      return "args" in statement ? (statement.args[0] as unknown[]) : [];
    };

    const { statement, text: written } = translateSql(
      "SELECT o.total, c.name FROM orders o LEFT JOIN customers c ON o.customerId = c._id WHERE o.total > 10 AND c.country = 'IT'",
    );
    expect(written.startsWith("db.orders.aggregate(")).toBe(true);
    expect("args" in statement && statement.args[0]).toEqual([
      { $match: { total: { $gt: 10 } } },
      { $lookup: { from: "customers", localField: "customerId", foreignField: "_id", as: "c" } },
      { $unwind: { path: "$c", preserveNullAndEmptyArrays: true } },
      { $match: { "c.country": "IT" } },
      { $project: { _id: 0, total: 1, name: "$c.name" } },
    ]);

    // A joined field is a column named after the field alone, as in SQL; a name taken already gets a number.
    expect(
      pipelineOf(
        "SELECT c.city, COUNT(*) AS n FROM orders o JOIN customers c ON o.customerId = c._id GROUP BY c.city",
      ).slice(-1)[0],
    ).toEqual({ $project: { _id: 0, city: "$_id.c_city", n: "$a1" } });
    expect(
      pipelineOf("SELECT o.name, c.name FROM orders o JOIN customers c ON o.customerId = c._id").slice(-1)[0],
    ).toEqual({ $project: { _id: 0, name: 1, name_2: "$c.name" } });

    const inner = translateSql("SELECT * FROM orders JOIN customers ON customers._id = orders.customerId").statement;
    expect("args" in inner && inner.args[0]).toEqual([
      { $lookup: { from: "customers", localField: "customerId", foreignField: "_id", as: "customers" } },
      { $unwind: "$customers" },
    ]);
  });

  it("translates UPDATE, DELETE and INSERT", () => {
    expect(text("UPDATE orders SET status = 'paid', paidAt = NULL, tries = tries + 1 WHERE _id = 5")).toBe(
      'db.orders.updateMany({ _id: 5 }, { $set: { status: "paid", paidAt: null }, $inc: { tries: 1 } })',
    );
    expect(text("UPDATE people SET name = nickname, n = n - 2")).toBe(
      'db.people.updateMany({}, [{ $set: { name: "$nickname", n: { $add: ["$n", -2] } } }])',
    );
    expect(text("DELETE FROM logs WHERE level = 'debug'")).toBe('db.logs.deleteMany({ level: "debug" })');
    expect(text("INSERT INTO people (name, address.city) VALUES ('Ada', 'Rome')")).toBe(
      'db.people.insertOne({ name: "Ada", address: { city: "Rome" } })',
    );
    expect(translateSql("INSERT INTO t (a) VALUES (1), (2)").statement).toMatchObject({
      method: "insertMany",
      args: [[{ a: 1 }, { a: 2 }]],
    });
  });

  it("says what is wrong and where", () => {
    const failure = (sql: string) => {
      try {
        translateSql(sql);
        return null;
      } catch (error) {
        return sqlErrorMessage(error, sql);
      }
    };

    expect(failure("SELEC * FROM t")).toBe(
      "A statement starts with SELECT, UPDATE, DELETE or INSERT (line 1, column 1)",
    );
    expect(failure("SELECT * FROM t WHERE")).toBe("Expected a field before the end (line 1, column 22)");
    expect(failure("SELECT name, COUNT(*) FROM t")).toBe(
      "name is neither in GROUP BY nor inside a function such as MAX(name) (line 1, column 8)",
    );
    expect(failure("SELECT * FROM t WHERE COUNT(*) > 1")).toBe(
      "COUNT(*) goes in HAVING, after GROUP BY, not in WHERE (line 1, column 23)",
    );
    expect(failure("SELECT * FROM t WHERE name = 'x")).toBe("A text in quotes is never closed (line 1, column 30)");
    expect(failure("SELECT * FROM a JOIN b ON a.x > b.y")).toContain("A JOIN matches two fields with =");
    expect(failure("SELECT * FROM t GROUP BY a")).toContain("SELECT * can't be grouped");
    expect(failure("INSERT INTO t (a, b) VALUES (1)")).toContain("1 values for 2 fields");
    expect(failure("SELECT * FROM t LIMIT 2.5")).toContain("LIMIT takes a whole number");
    expect(failure("SELECT * FROM t\nWHERE a = 1 b = 2")).toBe("Unexpected b here (line 2, column 13)");
  });

  it("escapes LIKE patterns", () => {
    expect(likePattern("50\\%_a.b")).toBe("^50%.a\\.b$");
  });
});

describe("SQL editor", () => {
  it("splits statements at semicolons and empty lines", () => {
    const script = "SELECT * FROM a;\nSELECT ';' FROM b\n\n-- only a comment\n\nSELECT *\nFROM c";
    expect(splitSql(script).map((span) => span.text)).toEqual([
      "SELECT * FROM a",
      "SELECT ';' FROM b",
      "SELECT *\nFROM c",
    ]);
  });

  it("knows the collection and completes", () => {
    expect(sqlCollection("SELECT a FROM `order items` WHERE x")).toBe("order items");
    expect(sqlCollection("update people set a = 1")).toBe("people");

    const context = {
      collections: ["orders", "people"],
      fieldsOf: (name: string) => (name === "orders" ? ["total", "status"] : []),
    };
    const script = "SELECT * FROM or";
    expect(sqlCompletions(script, script.length, context, script)?.items.map((item) => item.label)).toEqual(["orders"]);
    const where = "SELECT * FROM orders WHERE st";
    expect(sqlCompletions(where, where.length, context, where)?.items.map((item) => item.label)).toEqual(["status"]);
    const keyword = "SELECT * FROM orders WHE";
    expect(sqlCompletions(keyword, keyword.length, context, keyword)?.items.map((item) => item.label)).toEqual([
      "WHERE",
    ]);
  });
});
