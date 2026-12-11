import { describe, expect, it } from "vitest";
import { canFollow, filterOn } from "./references";

const oid = { $oid: "507f1f77bcf86cd799439011" };

describe("canFollow", () => {
  it("follows ObjectIds anywhere but a document's own _id", () => {
    expect(canFollow(oid, "customerId")).toBe(true);
    expect(canFollow(oid, "lines.0.product")).toBe(true);
    expect(canFollow(oid, "meta._id")).toBe(true);
    expect(canFollow(oid, "_id")).toBe(false);
  });

  it("follows other id-like values only in fields named like references", () => {
    expect(canFollow("cust_42", "customerId")).toBe(true);
    expect(canFollow({ $numberInt: "7" }, "order_id")).toBe(true);
    expect(canFollow("A1", "items.3.productRef")).toBe(true);
    expect(canFollow("Ada", "name")).toBe(false);
    expect(canFollow("Valid", "status")).toBe(false);
    expect(canFollow(true, "deletedId")).toBe(false);
    expect(canFollow({ a: 1 }, "parentId")).toBe(false);
  });
});

describe("filterOn", () => {
  it("filters on the field holding the value", () => {
    expect(filterOn("customerId", oid)).toEqual({
      conditions: [{ field: "customerId", operator: "eq", value: oid }],
      match: "all",
      sort: null,
    });
  });
});
