import { describe, expect, it } from "vitest";
import { askableConditions, asksOf, defaultLabel, fillAsks, hasAsks, setAsks } from "./filterParameters";
import { describeState, parseCollectionFilters, type FilterState } from "./savedFilters";

const state: FilterState = {
  conditions: [
    { field: "customer.name", operator: "eq", value: "Acme" },
    {
      group: [
        { field: "total", operator: "gt", value: 100 },
        { field: "coupon", operator: "exists", value: null },
      ],
    },
    { field: "createdAt", operator: "within", value: { amount: 7, unit: "days" } },
    { field: "deletedAt", operator: "eq", value: null },
  ],
  match: "all",
  sort: null,
};

describe("filter parameters", () => {
  it("offers to ask only for typed values", () => {
    expect(askableConditions(state).map(({ key }) => key)).toEqual(["0", "1.0"]);
  });

  it("marks, describes and fills the asked values", () => {
    const asked = setAsks(state, { "0": " customer ", "1.0": "minimum", "1.1": "ignored", "2": "ignored" });

    expect(asksOf(asked).map(({ key, condition }) => [key, condition.ask])).toEqual([
      ["0", "customer"],
      ["1.0", "minimum"],
    ]);
    expect(hasAsks(asked)).toBe(true);
    expect(describeState(asked)).toContain("customer.name is ‹customer›");

    const filled = fillAsks(asked, { "0": "Globex", "1.0": 250 });
    expect(hasAsks(filled)).toBe(false);
    expect(filled.conditions[0]).toEqual({ field: "customer.name", operator: "eq", value: "Globex" });
    expect(filled.conditions[1]).toEqual({
      group: [
        { field: "total", operator: "gt", value: 250 },
        { field: "coupon", operator: "exists", value: null },
      ],
    });
  });

  it("stops asking when the label is cleared", () => {
    const asked = setAsks(state, { "0": "customer" });
    expect(hasAsks(setAsks(asked, { "0": "  " }))).toBe(false);
  });

  it("keeps a question through storage, and drops one that can't be asked", () => {
    const stored = parseCollectionFilters({
      saved: [
        {
          id: "a",
          name: "By customer",
          state: {
            conditions: [
              { field: "customer", operator: "eq", value: "Acme", ask: "customer" },
              { field: "coupon", operator: "exists", value: null, ask: "coupon" },
            ],
            match: "all",
            sort: null,
          },
        },
      ],
      recent: [],
    });

    expect(asksOf(stored.saved[0].state).map(({ condition }) => condition.ask)).toEqual(["customer"]);
    expect(stored.saved[0].state.conditions[1]).toEqual({ field: "coupon", operator: "exists", value: null });
  });

  it("names a question after the last part of the field", () => {
    expect(defaultLabel("customer.name")).toBe("name");
    expect(defaultLabel("status")).toBe("status");
    expect(defaultLabel("*")).toBe("text");
  });
});
