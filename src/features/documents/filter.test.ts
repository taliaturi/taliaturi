import { describe, expect, it } from "vitest";
import type { EJson } from "../../services/mongoApiService";
import {
  ANY_FIELD,
  compileFilter,
  compileSort,
  hasSearch,
  searchClause,
  withoutCondition,
  detectKind,
  normalizeItems,
  operatorsFor,
  kindOfField,
  kindOfValue,
  mergeSchema,
  parseValue,
  toLocalInput,
  valueToText,
  type Condition,
} from "./filter";

const condition = (field: string, operator: Condition["operator"], value: Condition["value"] = null): Condition => ({
  id: field + operator,
  field,
  operator,
  value,
});

describe("searching every field", () => {
  const fields = [
    { path: "_id", types: ["ObjectId"] },
    { path: "name", types: ["String"] },
    { path: "customer.email", types: ["String", "Null"] },
    { path: "tags", types: ["Array", "String"] },
    { path: "total", types: ["Int32", "Double"] },
    { path: "createdBy", types: ["ObjectId"] },
    { path: "address", types: ["Object"] },
  ];
  const regex = (text: string) => ({ $regex: text, $options: "i" });

  it("looks for the text in every string field, arrays of strings included", () => {
    expect(searchClause(" Rossi ", fields)).toEqual({
      $or: [{ name: regex("Rossi") }, { "customer.email": regex("Rossi") }, { tags: regex("Rossi") }],
    });
  });

  it("matches a number in number fields too", () => {
    expect(searchClause("42", fields).$or).toContainEqual({ total: 42 });
    expect(searchClause("4.5", fields).$or).toContainEqual({ total: 4.5 });
    expect(searchClause("12345678901234567890", fields).$or).not.toContainEqual(
      expect.objectContaining({ total: expect.anything() }),
    );
  });

  it("matches an ObjectId in ObjectId fields too", () => {
    const or = searchClause("507F1F77BCF86CD799439011", fields).$or;

    expect(or).toContainEqual({ _id: { $oid: "507f1f77bcf86cd799439011" } });
    expect(or).toContainEqual({ createdBy: { $oid: "507f1f77bcf86cd799439011" } });
  });

  it("escapes the text and matches nothing when there is nowhere to look", () => {
    expect(searchClause("a.b(c", [{ path: "name", types: ["String"] }])).toEqual({ name: regex("a\\.b\\(c") });
    expect(searchClause("x", [])).toEqual({ $expr: false });
  });

  it("is compiled with the other conditions and inside groups", () => {
    const search = condition(ANY_FIELD, "contains", "ada");
    const only = [{ path: "name", types: ["String"] }];

    expect(JSON.parse(compileFilter([search, condition("total", "gt", 5)], "all", only))).toEqual({
      $and: [{ name: regex("ada") }, { total: { $gt: 5 } }],
    });
    expect(JSON.parse(compileFilter([{ id: "g", group: [search, condition("vip", "exists")] }], "all", only))).toEqual({
      $or: [{ name: regex("ada") }, { vip: { $exists: true } }],
    });
    expect(hasSearch([{ id: "g", group: [condition("a", "exists"), search] }])).toBe(true);
    expect(hasSearch([condition("a", "exists")])).toBe(false);
  });
});

describe("dates in words", () => {
  it("are compiled into dates counted back from now", () => {
    const now = new Date(2026, 9, 15, 14, 30);
    const filter = JSON.parse(compileFilter([condition("createdAt", "within", { amount: 1, unit: "day" })], "all", [], now));

    expect(filter).toEqual({ createdAt: { $gte: { $date: { $numberLong: String(new Date(2026, 9, 14, 14, 30).getTime()) } } } });
  });

  it("are offered for date fields only", () => {
    expect(operatorsFor("date")).toContain("within");
    expect(operatorsFor("number")).not.toContain("within");
    expect(operatorsFor("raw")).not.toContain("during");
  });
});

describe("withoutCondition", () => {
  const a = condition("a", "exists");
  const b = condition("b", "exists");
  const c = condition("c", "exists");

  it("takes a condition out at the top level or from a group", () => {
    expect(withoutCondition([a, b], a.id)).toEqual([b]);
    expect(withoutCondition([a, { id: "g", group: [b, c, condition("d", "exists")] }], b.id)).toEqual([
      a,
      { id: "g", group: [c, condition("d", "exists")] },
    ]);
  });

  it("leaves a group of one as that condition, and an unknown id changes nothing", () => {
    expect(withoutCondition([{ id: "g", group: [b, c] }], b.id)).toEqual([c]);
    expect(withoutCondition([a, { id: "g", group: [b, c] }], "missing")).toEqual([a, { id: "g", group: [b, c] }]);
  });
});

describe("compileFilter", () => {
  it("returns an empty string without conditions", () => {
    expect(compileFilter([], "all")).toBe("");
  });

  it("compiles a single condition without a wrapper", () => {
    expect(compileFilter([condition("status", "eq", "active")], "all")).toBe('{"status":{"$eq":"active"}}');
  });

  it("combines conditions with $and or $or", () => {
    const conditions = [condition("total", "gt", 100), condition("total", "lte", 500)];

    expect(JSON.parse(compileFilter(conditions, "all"))).toEqual({
      $and: [{ total: { $gt: 100 } }, { total: { $lte: 500 } }],
    });
    expect(JSON.parse(compileFilter(conditions, "any"))).toHaveProperty("$or");
  });

  it("keeps Extended JSON values intact", () => {
    const id = { $oid: "507f1f77bcf86cd799439011" };
    expect(JSON.parse(compileFilter([condition("_id", "ne", id)], "all"))).toEqual({ _id: { $ne: id } });
  });

  it("escapes regex characters in text searches", () => {
    expect(JSON.parse(compileFilter([condition("email", "contains", "a.b+c")], "all"))).toEqual({
      email: { $regex: "a\\.b\\+c", $options: "i" },
    });
    expect(JSON.parse(compileFilter([condition("name", "startsWith", "Ad")], "all")).name.$regex).toBe("^Ad");
    expect(JSON.parse(compileFilter([condition("name", "endsWith", "ce")], "all")).name.$regex).toBe("ce$");
  });

  it("compiles presence checks", () => {
    expect(compileFilter([condition("coupon", "exists")], "all")).toBe('{"coupon":{"$exists":true}}');
    expect(compileFilter([condition("coupon", "notExists")], "all")).toBe('{"coupon":{"$exists":false}}');
  });
});

describe("groups", () => {
  const active = condition("status", "eq", "active");
  const expensive = condition("total", "gt", 100);
  const hasCoupon = condition("coupon", "exists");
  const group = (...conditions: Condition[]) => ({ id: "g", group: conditions });

  it("combines a group the opposite way to the filter", () => {
    expect(JSON.parse(compileFilter([active, group(expensive, hasCoupon)], "all"))).toEqual({
      $and: [{ status: { $eq: "active" } }, { $or: [{ total: { $gt: 100 } }, { coupon: { $exists: true } }] }],
    });
    expect(JSON.parse(compileFilter([active, group(expensive, hasCoupon)], "any"))).toEqual({
      $or: [{ status: { $eq: "active" } }, { $and: [{ total: { $gt: 100 } }, { coupon: { $exists: true } }] }],
    });
  });

  it("compiles a lone group without an outer wrapper", () => {
    expect(JSON.parse(compileFilter([group(expensive, hasCoupon)], "all"))).toEqual({
      $or: [{ total: { $gt: 100 } }, { coupon: { $exists: true } }],
    });
  });

  it("treats a group of one as its condition and drops empty groups", () => {
    expect(normalizeItems([group(expensive), active, group()])).toEqual([expensive, active]);
    expect(compileFilter([group(expensive)], "all")).toBe('{"total":{"$gt":100}}');
    expect(compileFilter([group()], "all")).toBe("");
  });
});

describe("compileSort", () => {
  it("compiles a sort or nothing", () => {
    expect(compileSort({ field: "createdAt", direction: -1 })).toBe('{"createdAt":-1}');
    expect(compileSort(null)).toBe("");
  });
});

describe("detectKind", () => {
  it.each([
    ["507f1f77bcf86cd799439011", "objectId"],
    ["42", "number"],
    ["-3.5e2", "number"],
    ["TRUE", "boolean"],
    ["null", "null"],
    ["2026-01-31", "date"],
    ["2026-01-31T14:30:00Z", "date"],
    ["hello", "string"],
    ["", "string"],
    ["12 apples", "string"],
  ])("%s is %s", (text, kind) => {
    expect(detectKind(text)).toBe(kind);
  });
});

describe("parseValue", () => {
  it("keeps strings verbatim, including surrounding spaces", () => {
    expect(parseValue(" 10100 ", "string")).toEqual({ ok: true, value: " 10100 " });
  });

  it("parses numbers by size", () => {
    expect(parseValue("42", "number")).toEqual({ ok: true, value: 42 });
    expect(parseValue("1.5", "number")).toEqual({ ok: true, value: 1.5 });
    expect(parseValue("9007199254740993", "number")).toEqual({
      ok: true,
      value: { $numberLong: "9007199254740993" },
    });
    expect(parseValue("abc", "number").ok).toBe(false);
  });

  it("parses ObjectIds, booleans and null", () => {
    expect(parseValue("507F1F77BCF86CD799439011", "objectId")).toEqual({
      ok: true,
      value: { $oid: "507f1f77bcf86cd799439011" },
    });
    expect(parseValue("xyz", "objectId").ok).toBe(false);
    expect(parseValue("False", "boolean")).toEqual({ ok: true, value: false });
    expect(parseValue("", "null")).toEqual({ ok: true, value: null });
  });

  it("parses dates as local time", () => {
    const expected = String(new Date(2026, 0, 31, 0, 0).getTime());

    expect(parseValue("2026-01-31", "date")).toEqual({ ok: true, value: { $date: { $numberLong: expected } } });
    expect(parseValue("not a date", "date").ok).toBe(false);
  });

  it("detects the kind when asked to", () => {
    expect(parseValue("42", "auto")).toEqual({ ok: true, value: 42 });
    expect(parseValue("forty-two", "auto")).toEqual({ ok: true, value: "forty-two" });
  });
});

describe("kinds and editor text", () => {
  it("maps values to kinds, keeping exotic types raw", () => {
    expect(kindOfValue("x")).toBe("string");
    expect(kindOfValue({ $numberLong: "5" })).toBe("number");
    expect(kindOfValue({ $oid: "507f1f77bcf86cd799439011" })).toBe("objectId");
    expect(kindOfValue({ $numberDecimal: "1.10" })).toBe("raw");
    expect(kindOfValue(null)).toBe("null");
  });

  it("round-trips a date through the editor without losing milliseconds", () => {
    const millis = new Date(2026, 4, 17, 9, 5, 3, 7).getTime();
    const value = { $date: { $numberLong: String(millis) } };
    const text = valueToText(value, "date");

    expect(text).toBe(toLocalInput(millis));
    expect(parseValue(text, "date")).toEqual({ ok: true, value });
  });

  it("shows numbers and ids as plain text", () => {
    expect(valueToText({ $numberInt: "7" }, "number")).toBe("7");
    expect(valueToText({ $oid: "507f1f77bcf86cd799439011" }, "objectId")).toBe("507f1f77bcf86cd799439011");
  });
});

describe("mergeSchema", () => {
  const documents: { [key: string]: EJson }[] = [
    {
      _id: { $oid: "507f1f77bcf86cd799439011" },
      customer: { name: "Ada", address: { city: "Torino" } },
      items: [{ sku: "A", qty: { $numberInt: "2" } }],
      tags: ["new"],
      note: null,
    },
    { _id: { $oid: "507f1f77bcf86cd799439012" }, note: "hello", total: { $numberDecimal: "9.99" } },
  ];

  const schema = mergeSchema([], documents);
  const typesOf = (path: string) => schema.find((field) => field.path === path)?.types;

  it("lists nested fields with dotted paths and no array indexes", () => {
    expect(schema.map((field) => field.path)).toEqual([
      "_id",
      "customer",
      "customer.name",
      "customer.address",
      "customer.address.city",
      "items",
      "items.sku",
      "items.qty",
      "tags",
      "note",
      "total",
    ]);
  });

  it("collects every type seen for a field", () => {
    expect(typesOf("note")).toEqual(["Null", "String"]);
    expect(typesOf("tags")).toEqual(["Array", "String"]);
    expect(typesOf("items")).toEqual(["Array", "Object"]);
  });

  it("picks the kind to type new values with", () => {
    expect(kindOfField(schema, "note")).toBe("string");
    expect(kindOfField(schema, "tags")).toBe("string");
    expect(kindOfField(schema, "items.qty")).toBe("number");
    expect(kindOfField(schema, "total")).toBe("number");
    expect(kindOfField(schema, "_id")).toBe("objectId");
    expect(kindOfField(schema, "customer")).toBe("auto");
    expect(kindOfField(schema, "unknown")).toBe("auto");
  });

  it("merges new documents into a known schema", () => {
    const merged = mergeSchema(schema, [{ note: { $numberInt: "1" }, extra: true }]);

    expect(merged.find((field) => field.path === "note")?.types).toEqual(["Null", "String", "Int32"]);
    expect(merged[merged.length - 1]).toEqual({ path: "extra", types: ["Boolean"] });
  });
});
