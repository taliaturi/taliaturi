import { describe, expect, it } from "vitest";
import type { FilterState } from "../documents/savedFilters";
import { byDay, copyText, filterHistory, makeEntry, parseQueryHistory, type QueryEntry } from "./queryHistory";

const where = { connectionId: "c1", database: "shop", collection: "orders" };
const state: FilterState = {
  conditions: [{ field: "status", operator: "eq", value: "paid" }],
  match: "all",
  sort: { field: "total", direction: -1 },
};

describe("query history", () => {
  it("makes entries that tell the same query apart", () => {
    const chips = makeEntry(where, { kind: "filter", state, filter: '{"status":"paid"}', sort: '{"total":-1}' }, 5);
    const json = makeEntry(where, { kind: "json", filter: '{"status":"paid"}', sort: '{"total":-1}' }, 6);
    const other = makeEntry(
      { ...where, collection: "people" },
      { kind: "json", filter: '{"status":"paid"}', sort: "" },
    );

    expect(chips.text).toBe('status is "paid", sorted by total ↓');
    expect(json.text).toBe('{"status":"paid"}  sort {"total":-1}');
    expect(chips.key).toBe(json.key);
    expect(other.key).not.toBe(json.key);
    expect(makeEntry({ ...where, collection: null }, { kind: "sql", text: " SELECT 1 " }).text).toBe("SELECT 1");
  });

  it("reads back only whole entries", () => {
    const good = makeEntry(where, { kind: "pipeline", text: "[]" });
    const filter = makeEntry(where, { kind: "filter", state, filter: "{}", sort: "" });
    expect(
      parseQueryHistory([good, filter, { ...good, kind: "nope" }, { ...filter, state: 3 }, null, { id: "x" }]),
    ).toEqual([good, filter]);
    expect(parseQueryHistory({})).toEqual([]);
  });

  it("filters by words, kind and connection", () => {
    const entries = [
      makeEntry(where, { kind: "filter", state, filter: '{"status":"paid"}', sort: "" }),
      makeEntry(where, { kind: "pipeline", text: '[{ $group: { _id: "$city" } }]' }),
      makeEntry({ ...where, connectionId: "c2", collection: null }, { kind: "sql", text: "SELECT * FROM people" }),
    ];
    const kinds = (filter: Parameters<typeof filterHistory>[1]) =>
      filterHistory(entries, filter).map((entry) => entry.kind);

    expect(kinds({ search: "", kind: "all", connectionId: null })).toEqual(["filter", "pipeline", "sql"]);
    expect(kinds({ search: "PAID orders", kind: "all", connectionId: null })).toEqual(["filter"]);
    expect(kinds({ search: "", kind: "shell", connectionId: null })).toEqual(["sql"]);
    expect(kinds({ search: "", kind: "all", connectionId: "c1" })).toEqual(["filter", "pipeline"]);
    expect(kinds({ search: "city", kind: "pipeline", connectionId: null })).toEqual(["pipeline"]);
  });

  it("groups by day", () => {
    const now = new Date(2026, 9, 20, 15, 0).getTime();
    const at = (day: number, hour = 10) => ({ at: new Date(2026, 9, day, hour).getTime() }) as QueryEntry;
    expect(
      byDay([at(20, 14), at(20, 9), at(19), at(3)], now).map((group) => [group.label, group.entries.length]),
    ).toEqual([
      ["Today", 2],
      ["Yesterday", 1],
      ["3 Oct", 1],
    ]);
  });

  it("copies the query as a statement", () => {
    expect(copyText(makeEntry(where, { kind: "json", filter: '{"a":1}', sort: '{"b":-1}' }))).toBe(
      'db.orders.find({"a":1}).sort({"b":-1})',
    );
    expect(copyText(makeEntry({ ...where, collection: "order items" }, { kind: "pipeline", text: "[]" }))).toBe(
      'db.getCollection("order items").aggregate([])',
    );
    expect(copyText(makeEntry(where, { kind: "mongosh", text: "show dbs" }))).toBe("show dbs");
  });
});
