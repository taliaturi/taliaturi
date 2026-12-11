import { describe, expect, it } from "vitest";
import { buildFilterFile, exportFileName, groupByCollection, mergeFilters, parseFilterFile } from "./filterFile";
import type { FilterState } from "./savedFilters";

const active: FilterState = {
  conditions: [{ field: "status", operator: "eq", value: "active" }],
  match: "all",
  sort: null,
};
const asked: FilterState = {
  conditions: [{ field: "customer", operator: "eq", value: "Acme", ask: "customer" }],
  match: "all",
  sort: { field: "total", direction: -1 },
};

describe("filter files", () => {
  it("reads back what it writes, questions included", () => {
    const file = buildFilterFile(
      [
        { database: "shop", collection: "orders", name: "Active", state: active },
        { database: "shop", collection: "audit.log", name: "By customer", state: asked },
      ],
      new Date("2026-10-17T10:00:00Z"),
    );

    expect(file.exportedAt).toBe("2026-10-17T10:00:00.000Z");
    expect(JSON.stringify(file)).not.toContain("connection");

    const parsed = parseFilterFile(JSON.stringify(file));
    expect(parsed).toEqual({ ok: true, filters: file.filters, skipped: 0 });
  });

  it("leaves out broken filters and refuses other files", () => {
    const parsed = parseFilterFile(
      JSON.stringify({
        format: "taliaturi.savedFilters",
        version: 1,
        filters: [
          { database: "shop", collection: "orders", name: "Fine", state: active },
          { database: "shop", collection: "orders", name: "", state: active },
          { database: "shop", name: "No collection", state: active },
          { database: "shop", collection: "orders", name: "Bad state", state: { conditions: "x" } },
        ],
      }),
    );

    expect(parsed.ok && parsed.filters.map((filter) => filter.name)).toEqual(["Fine"]);
    expect(parsed.ok && parsed.skipped).toBe(3);
    expect(parseFilterFile("{ nope")).toEqual({ ok: false, error: "The file is not JSON." });
    expect(parseFilterFile("{}").ok).toBe(false);
    expect(parseFilterFile(JSON.stringify({ format: "taliaturi.savedFilters", version: 9, filters: [] })).ok).toBe(
      false,
    );
  });

  it("merges by name, replacing whatever has the same one", () => {
    const merged = mergeFilters(
      [{ id: "1", name: "active", state: asked }],
      [
        { name: "Active", state: active },
        { name: "New one", state: asked },
      ],
    );

    expect([merged.added, merged.replaced]).toEqual([1, 1]);
    expect(merged.saved.map((filter) => [filter.id === "1", filter.name])).toEqual([
      [true, "Active"],
      [false, "New one"],
    ]);
    expect(merged.saved[0].state).toEqual(active);
  });

  it("groups by collection and names the file", () => {
    const groups = groupByCollection([
      { database: "shop", collection: "orders", name: "A", state: active },
      { database: "crm", collection: "people", name: "B", state: active },
      { database: "shop", collection: "orders", name: "C", state: active },
    ]);

    expect([...groups.keys()]).toEqual(["shop.orders", "crm.people"]);
    expect(groups.get("shop.orders")?.map((filter) => filter.name)).toEqual(["A", "C"]);
    expect(exportFileName("shop.orders")).toBe("shop.orders filters.json");
    expect(exportFileName("Prod: main")).toBe("Prod_ main filters.json");
  });
});
