import { describe, expect, it } from "vitest";
import type { FieldInfo } from "./filter";
import { readFilter } from "./naturalFilter";

const fields: FieldInfo[] = [
  { path: "_id", types: ["ObjectId"] },
  { path: "status", types: ["String"] },
  { path: "total", types: ["Int32", "Double"] },
  { path: "createdAt", types: ["Date"] },
  { path: "customer.email", types: ["String"] },
  { path: "customer.name", types: ["String"] },
  { path: "vip", types: ["Boolean"] },
  { path: "coupon", types: ["String", "Null"] },
  { path: "items.sku", types: ["String"] },
];

const read = (text: string) => readFilter(text, fields);

describe("readFilter", () => {
  it("reads conditions joined by and or commas", () => {
    expect(read("status is active and total over 100, vip is yes")).toEqual({
      items: [
        { field: "status", operator: "eq", value: "active" },
        { field: "total", operator: "gt", value: 100 },
        { field: "vip", operator: "eq", value: true },
      ],
      sort: null,
      notUnderstood: [],
    });
  });

  it("knows the usual ways of saying each comparison", () => {
    const one = (text: string) => read(text).items[0];

    expect(one("status is not cancelled")).toEqual({ field: "status", operator: "ne", value: "cancelled" });
    expect(one("status != cancelled")).toEqual({ field: "status", operator: "ne", value: "cancelled" });
    expect(one("total >= 10")).toEqual({ field: "total", operator: "gte", value: 10 });
    expect(one("total at most 9.5")).toEqual({ field: "total", operator: "lte", value: 9.5 });
    expect(one("total under 3")).toEqual({ field: "total", operator: "lt", value: 3 });
    expect(one("status active")).toEqual({ field: "status", operator: "eq", value: "active" });
    expect(one("customer name contains Ros")).toEqual({ field: "customer.name", operator: "contains", value: "Ros" });
    expect(one("status starts with pend")).toEqual({ field: "status", operator: "startsWith", value: "pend" });
    expect(one('status is "on hold"')).toEqual({ field: "status", operator: "eq", value: "on hold" });
  });

  it("finds fields by their path or by their last name, whatever the case and spacing", () => {
    expect(read("Email is ada@example.com").items[0]).toMatchObject({ field: "customer.email", value: "ada@example.com" });
    expect(read("customer email is a@b.c").items[0]).toMatchObject({ field: "customer.email" });
    expect(read("CREATED AT today").items[0]).toMatchObject({ field: "createdAt", operator: "during" });
    expect(read("sku is A1").items[0]).toMatchObject({ field: "items.sku", value: "A1" });
    // Two fields end in "name"-like parts only once here, but "customer" alone names none.
    expect(read("customer is x").notUnderstood).toEqual(["customer is x"]);
  });

  it("reads presence", () => {
    expect(read("coupon exists").items).toEqual([{ field: "coupon", operator: "exists", value: null }]);
    expect(read("coupon is missing").items).toEqual([{ field: "coupon", operator: "notExists", value: null }]);
    expect(read("without coupon").items).toEqual([{ field: "coupon", operator: "notExists", value: null }]);
    expect(read("with coupon").items).toEqual([{ field: "coupon", operator: "exists", value: null }]);
  });

  it("reads dates in words on date fields", () => {
    expect(read("created in the last 30 days").items).toEqual([
      { field: "createdAt", operator: "within", value: { amount: 30, unit: "day" } },
    ]);
    expect(read("created at in the last 7 days").items).toEqual([
      { field: "createdAt", operator: "within", value: { amount: 7, unit: "day" } },
    ]);
    expect(read("createdAt this month").items[0]).toMatchObject({ operator: "during", value: { period: "thisMonth" } });
    expect(read("createdAt older than 1 year").items[0]).toMatchObject({ operator: "olderThan" });
    expect(read("createdAt before 2026-01-31").items[0]).toMatchObject({ operator: "lt", value: { $date: expect.anything() } });
    expect(read("createdAt since 2026-01-01").items[0]).toMatchObject({ operator: "gte" });
  });

  it("reads ranges and lends a field to the clauses that leave it out", () => {
    expect(read("total between 10 and 20").items).toEqual([
      { field: "total", operator: "gte", value: 10 },
      { field: "total", operator: "lte", value: 20 },
    ]);
    expect(read("total over 10 and under 100").items).toEqual([
      { field: "total", operator: "gt", value: 10 },
      { field: "total", operator: "lt", value: 100 },
    ]);
  });

  it("turns or into a group", () => {
    expect(read("status is new or paid, total over 5").items).toEqual([
      {
        group: [
          { field: "status", operator: "eq", value: "new" },
          { field: "status", operator: "eq", value: "paid" },
        ],
      },
      { field: "total", operator: "gt", value: 5 },
    ]);
  });

  it("reads the sort", () => {
    expect(read("status is new, sorted by total descending").sort).toEqual({ field: "total", direction: -1 });
    expect(read("order by customer name").sort).toEqual({ field: "customer.name", direction: 1 });
    expect(read("vip is true newest first")).toMatchObject({ sort: { field: "createdAt", direction: -1 }, items: [{ field: "vip" }] });
  });

  it("drops leading words and keeps values as typed", () => {
    expect(read("Show me documents where Status is Active.").items).toEqual([
      { field: "status", operator: "eq", value: "Active" },
    ]);
  });

  it("hands back what it can't read instead of guessing", () => {
    expect(read("status is new and colour is red, total over lots, sorted by nothing")).toEqual({
      items: [{ field: "status", operator: "eq", value: "new" }],
      sort: null,
      notUnderstood: ["sorted by nothing", "colour is red", "total over lots"],
    });
    expect(read("")).toEqual({ items: [], sort: null, notUnderstood: [] });
  });

  it("takes a field's name without its usual ending only when one field fits", () => {
    const withIds: FieldInfo[] = [
      { path: "customerId", types: ["ObjectId"] },
      { path: "updated_on", types: ["Date"] },
      { path: "shipDate", types: ["Date"] },
      { path: "shipTime", types: ["String"] },
    ];

    expect(readFilter("customer exists", withIds).items[0]).toMatchObject({ field: "customerId" });
    expect(readFilter("updated today", withIds).items[0]).toMatchObject({ field: "updated_on", operator: "during" });
    expect(readFilter("ship today", withIds).notUnderstood).toEqual(["ship today"]);
  });
});
