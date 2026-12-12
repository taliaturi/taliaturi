# The shell and SQL

## The shell

A database's menu opens **Open shell**: a tab where statements are written as in `mongosh`:

```js
db.orders.find({ status: "paid" }).sort({ total: -1 }).limit(10)
db.orders.updateMany({ status: "pending" }, { $set: { status: "cancelled" } })
db.orders.aggregate([{ $group: { _id: "$country", total: { $sum: "$total" } } }])
show collections
use shop
```

Ctrl Enter runs the statement under the cursor; you can also run them all. Completion offers collections, methods,
fields and operators. Results appear latest first, and each connection keeps a history of what was run.

The shell runs these statements, not arbitrary JavaScript: there are no variables, loops or functions.

## The dry run

Before a statement writes, Taliaturi works out what it would do, without writing:

- how many documents an update, a replacement or a delete would touch, out of how many;
- whether an upsert would insert, and how many documents an insert would add;
- what a drop would take with it;
- the first ten documents, field by field, **before and after**.

Nothing is written until you choose **Run** (**Run on production** on a production connection, in red for deletes and
drops). For most update operators the "after" is computed by the server itself; where it can't be shown, the dry run
says so and still lists the documents.

The dry run is on by default and can be turned off in **Settings → Shell**.

## SQL

The shell also understands SQL, translated into MongoDB:

```sql
SELECT status, COUNT(*) AS n, SUM(total) FROM orders
WHERE year = 2026 GROUP BY status HAVING COUNT(*) > 5 ORDER BY n DESC LIMIT 3

SELECT o.total, c.name FROM orders o LEFT JOIN customers c ON o.customerId = c._id WHERE o.total > 10

UPDATE orders SET status = 'paid', tries = tries + 1 WHERE _id = 5
DELETE FROM logs WHERE level = 'debug'
INSERT INTO people (name, address.city) VALUES ('Ada', 'Rome')
```

Supported: `SELECT` with `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT`, `OFFSET`, `DISTINCT`, `COUNT`, `SUM`,
`AVG`, `MIN`, `MAX`, and `JOIN` and `LEFT JOIN` on equal fields; `UPDATE … SET`, `DELETE FROM` and
`INSERT INTO … VALUES`.

Each statement is shown with the MongoDB statement it became, which you can copy, so SQL is also a way to learn
MongoDB's syntax. **Translate** shows the translation without running it. Subqueries, `UNION`, expressions in
`SELECT` and joins on anything but equal fields are not translated.

## Generated code

The filter and sort of the documents, a pipeline, and any `find()` or `aggregate()` run in the shell (SQL included)
can be shown as code for the official **Node.js, Python (PyMongo), Java and C#** drivers, with values in each
driver's types. Choose the query alone, or a whole program that reads the connection string from the
`MONGODB_URI` environment variable.

## The query history

Every filter applied to documents, every pipeline run and every shell or SQL statement is remembered, across
connections: the latest 1,000. Open **Query history** from the status bar or the command palette to search them,
narrow them to filters, pipelines or shell, and put one back where it ran. Entries can be copied as shell statements,
removed, or all cleared.
