import { describe, expect, it } from "vitest";
import {
  describeState,
  parseAllSavedFilters,
  parseCollectionFilters,
  recordRecent,
  saveFilter,
  toConditions,
  toState,
  type FilterState,
  type StoredCondition,
  type StoredItem,
} from "./savedFilters";

const active: StoredCondition = { field: "status", operator: "eq", value: "active" };
const expensive: StoredCondition = { field: "total", operator: "gt", value: 100 };
const hasCoupon: StoredCondition = { field: "coupon", operator: "exists", value: null };

const state = (conditions: StoredItem[], extra: Partial<FilterState> = {}): FilterState => ({
  conditions,
  match: "all",
  sort: null,
  ...extra,
});

describe("recordRecent", () => {
  it("ignores states without conditions", () => {
    const recent = [state([active])];
    expect(recordRecent(recent, state([], { sort: { field: "total", direction: 1 } }))).toBe(recent);
  });

  it("returns the same array when the latest entry is repeated", () => {
    const recent = [state([active])];
    expect(recordRecent(recent, state([active]))).toBe(recent);
  });

  it("keeps only the latest form of a filter built chip by chip", () => {
    const first = recordRecent([], state([active]));
    const second = recordRecent(first, state([active, expensive]));

    expect(second).toEqual([state([active, expensive])]);
  });

  it("keeps the wider filter when a chip is removed", () => {
    const recent = recordRecent([state([active, expensive])], state([active]));
    expect(recent).toEqual([state([active]), state([active, expensive])]);
  });

  it("moves a repeated older filter to the front without duplicating it", () => {
    const recent = recordRecent([state([expensive]), state([active])], state([active]));
    expect(recent).toEqual([state([active]), state([expensive])]);
  });

  it("treats a different match mode as a different filter", () => {
    const recent = recordRecent([state([active, expensive])], state([active, expensive], { match: "any" }));
    expect(recent).toHaveLength(2);
  });

  it("keeps only the latest sort of the same filter", () => {
    const sorted = state([active], { sort: { field: "total", direction: -1 } });

    expect(recordRecent([state([active])], sorted)).toEqual([sorted]);
    expect(recordRecent([sorted], state([active]))).toEqual([state([active])]);
  });

  it("keeps at most ten entries", () => {
    let recent: FilterState[] = [];

    for (let index = 0; index < 15; index += 1) {
      recent = recordRecent(recent, state([{ field: "n", operator: "eq", value: index }]));
    }

    expect(recent).toHaveLength(10);
    expect(recent[0].conditions[0]).toEqual({ field: "n", operator: "eq", value: 14 });
  });
});

describe("groups", () => {
  const grouped = state([active, { group: [expensive, hasCoupon] }]);

  it("describes groups in brackets, combined the opposite way", () => {
    expect(describeState(grouped)).toBe('status is "active" and (total > 100 or coupon exists)');
    expect(describeState({ ...grouped, match: "any" })).toBe('status is "active" or (total > 100 and coupon exists)');
    expect(describeState(state([{ group: [expensive, hasCoupon] }]))).toBe("total > 100 or coupon exists");
  });

  it("round-trips through the stored form", () => {
    const items = toConditions(grouped);

    expect(items).toHaveLength(2);
    expect(toState(items, "all", null)).toEqual(grouped);
    expect(parseCollectionFilters(JSON.parse(JSON.stringify({ recent: [grouped] }))).recent).toEqual([grouped]);
  });

  it("stores a group of one as a plain condition", () => {
    expect(toState([{ id: "g", group: [{ id: "c", ...expensive }] }], "all", null)).toEqual(state([expensive]));
    expect(parseCollectionFilters({ recent: [{ conditions: [{ group: [expensive] }, { group: [] }] }] }).recent).toEqual([
      state([expensive]),
    ]);
  });

  it("drops a stored filter whose group is malformed", () => {
    expect(parseCollectionFilters({ recent: [{ conditions: [{ group: [expensive, { field: 1 }] }] }] }).recent).toEqual([]);
  });

  it("sees a condition growing into a group as the same filter being built", () => {
    expect(recordRecent([state([active, expensive])], state([active, { group: [expensive, hasCoupon] }]))).toEqual([
      state([active, { group: [expensive, hasCoupon] }]),
    ]);
  });
});

describe("saveFilter", () => {
  it("appends a new filter", () => {
    const saved = saveFilter([], "Active", state([active]));
    expect(saved).toMatchObject([{ name: "Active", state: state([active]) }]);
  });

  it("replaces a filter with the same name, keeping its id", () => {
    const first = saveFilter([], "Active", state([active]));
    const second = saveFilter(first, "active", state([active, expensive]));

    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ id: first[0].id, name: "active", state: state([active, expensive]) });
  });
});

describe("describeState", () => {
  it("describes conditions, match mode and sort", () => {
    expect(describeState(state([active, expensive]))).toBe('status is "active" and total > 100');
    expect(describeState(state([{ field: "*", operator: "contains", value: "rossi" }]))).toBe('any field contains "rossi"');
    expect(describeState(state([{ field: "at", operator: "within", value: { amount: 7, unit: "day" } }]))).toBe(
      "at in the last 7 days",
    );
    expect(describeState(state([active, hasCoupon], { match: "any" }))).toBe('status is "active" or coupon exists');
    expect(describeState(state([active], { sort: { field: "createdAt", direction: -1 } }))).toBe(
      'status is "active", sorted by createdAt ↓',
    );
  });

  it("shows typed values the way the documents do", () => {
    expect(describeState(state([{ field: "_id", operator: "eq", value: { $oid: "507f1f77bcf86cd799439011" } }]))).toBe(
      "_id is 507f1f77bcf86cd799439011",
    );
  });
});

describe("conditions round trip", () => {
  it("drops ids when storing and creates new ones when loading", () => {
    const stored = toState([{ id: "x", ...active }], "any", null);
    const loaded = toConditions(stored);

    expect(stored.conditions[0]).not.toHaveProperty("id");
    expect(loaded[0]).toMatchObject(active);
    expect(loaded[0].id).not.toBe("x");
  });
});

describe("parseCollectionFilters", () => {
  it("returns empty lists for missing or malformed data", () => {
    expect(parseCollectionFilters(null)).toEqual({ saved: [], recent: [] });
    expect(parseCollectionFilters("oops")).toEqual({ saved: [], recent: [] });
    expect(parseCollectionFilters({ saved: "no", recent: 3 })).toEqual({ saved: [], recent: [] });
  });

  it("reads back what was stored", () => {
    const stored = {
      saved: [{ id: "1", name: "Active", state: state([active], { sort: { field: "total", direction: -1 } }) }],
      recent: [state([expensive], { match: "any" })],
    };

    expect(parseCollectionFilters(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
  });

  it("drops entries with an unexpected shape and keeps the rest", () => {
    const parsed = parseCollectionFilters({
      saved: [
        { id: "1", name: "Good", state: state([active]) },
        { id: "2", name: "Unknown operator", state: { conditions: [{ field: "a", operator: "like", value: 1 }] } },
        { name: "No id", state: state([active]) },
      ],
      recent: [state([active]), { conditions: "nope" }],
    });

    expect(parsed.saved.map((filter) => filter.name)).toEqual(["Good"]);
    expect(parsed.recent).toEqual([state([active])]);
  });
});

describe("parseAllSavedFilters", () => {
  it("lists the saved filters of every collection with where they belong", () => {
    const store = {
      "conn-1": {
        "shop.orders": { saved: [{ id: "1", name: "Active", state: state([active]) }], recent: [state([expensive])] },
        "shop.audit.log": { saved: [{ id: "2", name: "Recent errors", state: state([expensive]) }] },
        "shop.empty": { saved: [], recent: [] },
      },
      "conn-2": { "crm.people": { saved: [{ id: "3", name: "VIP", state: state([hasCoupon]) }] } },
    };

    expect(parseAllSavedFilters(store).map(({ filter, ...location }) => ({ ...location, name: filter.name }))).toEqual([
      { connectionId: "conn-1", database: "shop", collection: "orders", name: "Active" },
      { connectionId: "conn-1", database: "shop", collection: "audit.log", name: "Recent errors" },
      { connectionId: "conn-2", database: "crm", collection: "people", name: "VIP" },
    ]);
  });

  it("ignores malformed entries", () => {
    expect(parseAllSavedFilters(null)).toEqual([]);
    expect(parseAllSavedFilters({ "conn-1": "oops", "conn-2": { nodot: { saved: [] }, "db.": {}, ".coll": {} } })).toEqual([]);
  });
});
