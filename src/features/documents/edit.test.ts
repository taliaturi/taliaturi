import { describe, expect, it } from "vitest";
import {
  arrayWithoutItem,
  renameProblem,
  editTypeOf,
  newFieldProblem,
  parseDocumentText,
  parseTyped,
  sameValue,
  textForEdit,
  valueAt,
  withoutId,
} from "./edit";

describe("editTypeOf", () => {
  it("names the BSON type of editable values", () => {
    expect(editTypeOf("x")).toBe("String");
    expect(editTypeOf({ $numberInt: "1" })).toBe("Int32");
    expect(editTypeOf({ $numberLong: "1" })).toBe("Int64");
    expect(editTypeOf({ $numberDouble: "1.5" })).toBe("Double");
    expect(editTypeOf({ $numberDecimal: "1.50" })).toBe("Decimal128");
    expect(editTypeOf({ $date: { $numberLong: "0" } })).toBe("Date");
    expect(editTypeOf(null)).toBe("Null");
    expect(editTypeOf(1.5)).toBe("Double");
  });

  it("edits objects and arrays as JSON", () => {
    expect(editTypeOf({ a: 1 })).toBe("JSON");
    expect(editTypeOf(["x"])).toBe("JSON");
    expect(editTypeOf({})).toBe("JSON");
  });

  it("refuses values that have no text form", () => {
    expect(editTypeOf({ $binary: { base64: "AA==", subType: "00" } })).toBeNull();
    expect(editTypeOf({ $regularExpression: { pattern: "a", options: "" } })).toBeNull();
  });
});

describe("parseTyped", () => {
  it("keeps the chosen numeric type", () => {
    expect(parseTyped("5", "Int32")).toEqual({ ok: true, value: { $numberInt: "5" } });
    expect(parseTyped("5", "Int64")).toEqual({ ok: true, value: { $numberLong: "5" } });
    expect(parseTyped("5", "Double")).toEqual({ ok: true, value: { $numberDouble: "5" } });
    expect(parseTyped("5.10", "Decimal128")).toEqual({ ok: true, value: { $numberDecimal: "5.10" } });
  });

  it("refuses values that would need another type instead of converting them", () => {
    expect(parseTyped("5.5", "Int32").ok).toBe(false);
    expect(parseTyped("2147483648", "Int32").ok).toBe(false);
    expect(parseTyped("-2147483648", "Int32")).toEqual({ ok: true, value: { $numberInt: "-2147483648" } });
    expect(parseTyped("9223372036854775808", "Int64").ok).toBe(false);
    expect(parseTyped("abc", "Double").ok).toBe(false);
    expect(parseTyped("", "Decimal128").ok).toBe(false);
  });

  it("keeps 64-bit integers exact", () => {
    expect(parseTyped("9007199254740993", "Int64")).toEqual({ ok: true, value: { $numberLong: "9007199254740993" } });
  });

  it("accepts the special doubles", () => {
    expect(parseTyped("NaN", "Double")).toEqual({ ok: true, value: { $numberDouble: "NaN" } });
    expect(parseTyped("-Infinity", "Double")).toEqual({ ok: true, value: { $numberDouble: "-Infinity" } });
  });

  it("keeps strings verbatim, even when they look like something else", () => {
    expect(parseTyped(" 00123 ", "String")).toEqual({ ok: true, value: " 00123 " });
    expect(parseTyped("", "String")).toEqual({ ok: true, value: "" });
  });

  it("parses the other types", () => {
    expect(parseTyped("TRUE", "Boolean")).toEqual({ ok: true, value: true });
    expect(parseTyped("507f1f77bcf86cd799439011", "ObjectId")).toEqual({
      ok: true,
      value: { $oid: "507f1f77bcf86cd799439011" },
    });
    expect(parseTyped("anything", "Null")).toEqual({ ok: true, value: null });
    expect(parseTyped("nope", "Date").ok).toBe(false);
  });
});

describe("editing objects and arrays", () => {
  const nested = { name: "Ada", qty: { $numberInt: "2" }, tags: ["a", "b"] };

  it("shows them as indented Extended JSON and reads them back unchanged", () => {
    const text = textForEdit(nested, "JSON");
    const parsed = parseTyped(text, "JSON");

    expect(text).toContain('\n  "name": "Ada"');
    expect(parsed.ok && sameValue(parsed.value, nested)).toBe(true);
  });

  it("accepts objects and arrays, empty ones included", () => {
    expect(parseTyped("{}", "JSON")).toEqual({ ok: true, value: {} });
    expect(parseTyped("[]", "JSON")).toEqual({ ok: true, value: [] });
    expect(parseTyped('[1, {"a": null}]', "JSON")).toEqual({ ok: true, value: [1, { a: null }] });
  });

  it("refuses single values and broken JSON", () => {
    for (const text of ["5", '"text"', "null", "true"]) {
      const parsed = parseTyped(text, "JSON");
      expect(!parsed.ok && parsed.error).toMatch(/choose its type/);
    }

    expect(parseTyped("{ a: 1 }", "JSON").ok).toBe(false);
    expect(parseTyped("   ", "JSON")).toEqual({ ok: false, error: "Enter a JSON object or array" });
  });
});

describe("locations inside a document", () => {
  const document = {
    _id: { $oid: "507f1f77bcf86cd799439011" },
    customer: { address: { city: "Torino" } },
    items: [{ sku: "A", tags: ["x", "y", "z"] }, { sku: "B", tags: [] }],
    tags: ["new", "gift"],
  };

  it("finds values by their location, array indexes included", () => {
    expect(valueAt(document, "customer.address.city")).toBe("Torino");
    expect(valueAt(document, "items.1.sku")).toBe("B");
    expect(valueAt(document, "items.0.tags.2")).toBe("z");
    expect(valueAt(document, "tags")).toEqual(["new", "gift"]);
    expect(valueAt(document, "missing.deeper")).toBeUndefined();
    expect(valueAt(document, "tags.5")).toBeUndefined();
    expect(valueAt(document, "customer.address.city.more")).toBeUndefined();
  });

  it("describes the removal of an array element as a new value for the array", () => {
    expect(arrayWithoutItem(document, "tags.0")).toEqual({ location: "tags", before: ["new", "gift"], after: ["gift"] });
    expect(arrayWithoutItem(document, "items.0.tags.1")).toEqual({
      location: "items.0.tags",
      before: ["x", "y", "z"],
      after: ["x", "z"],
    });
    expect(arrayWithoutItem(document, "items.1")?.after).toEqual([{ sku: "A", tags: ["x", "y", "z"] }]);
  });

  it("refuses locations that are not an element of an array", () => {
    expect(arrayWithoutItem(document, "tags")).toBeNull();
    expect(arrayWithoutItem(document, "customer.address")).toBeNull();
    expect(arrayWithoutItem(document, "tags.9")).toBeNull();
    expect(arrayWithoutItem(document, "tags.x")).toBeNull();
  });
});

describe("editing round trip", () => {
  it.each([
    ["String", "hello"],
    ["Int32", { $numberInt: "42" }],
    ["Int64", { $numberLong: "9007199254740993" }],
    ["Double", { $numberDouble: "1.5" }],
    ["Decimal128", { $numberDecimal: "19.90" }],
    ["Boolean", false],
    ["Date", { $date: { $numberLong: "1760000000123" } }],
    ["ObjectId", { $oid: "507f1f77bcf86cd799439011" }],
    ["Null", null],
  ] as const)("saving an untouched %s leaves it identical", (type, value) => {
    const parsed = parseTyped(textForEdit(value, type), type);

    expect(parsed.ok && sameValue(parsed.value, value)).toBe(true);
  });
});

describe("newFieldProblem", () => {
  const document = {
    _id: { $oid: "507f1f77bcf86cd799439011" },
    status: "active",
    customer: { name: "Ada", address: { city: "Torino" } },
    items: [{ sku: "A" }],
  };

  it("accepts new top-level and nested fields", () => {
    expect(newFieldProblem(document, "coupon")).toBeNull();
    expect(newFieldProblem(document, "customer.email")).toBeNull();
    expect(newFieldProblem(document, "customer.address.zip")).toBeNull();
    expect(newFieldProblem(document, "shipping.method")).toBeNull();
  });

  it("refuses fields that already exist", () => {
    expect(newFieldProblem(document, "status")).toMatch(/already exists/);
    expect(newFieldProblem(document, "customer.address.city")).toMatch(/already exists/);
    expect(newFieldProblem(document, "customer")).toMatch(/already exists/);
  });

  it("refuses paths that go through a value or an array", () => {
    expect(newFieldProblem(document, "status.code")).toMatch(/holds a value/);
    expect(newFieldProblem(document, "_id.x")).toMatch(/_id/);
    expect(newFieldProblem(document, "items.sku")).toMatch(/is an array/);
  });

  it("refuses malformed names", () => {
    expect(newFieldProblem(document, "")).toMatch(/Enter a field name/);
    expect(newFieldProblem(document, "a..b")).toMatch(/can't be empty/);
    expect(newFieldProblem(document, "trailing.")).toMatch(/can't be empty/);
    expect(newFieldProblem(document, "$set")).toMatch(/can't start with \$/);
    expect(newFieldProblem(document, "_id")).toMatch(/_id/);
  });
});


describe("renameProblem", () => {
  const document = { _id: 1, name: "Ada", customer: { mail: "a@b.c", city: "Rome" } };

  it("accepts a new name in the same object", () => {
    expect(renameProblem(document, "name", "fullName")).toBeNull();
    expect(renameProblem(document, "customer.mail", "email")).toBeNull();
    // The same name elsewhere is no clash.
    expect(renameProblem(document, "customer.mail", "name")).toBeNull();
  });

  it("refuses names that are taken or invalid", () => {
    expect(renameProblem(document, "customer.mail", "city")).toBe("There is already a field named city here");
    expect(renameProblem(document, "name", "")).toBe("Enter the new name");
    expect(renameProblem(document, "name", "name")).toBe("This is its name already");
    expect(renameProblem(document, "name", "a.b")).not.toBeNull();
    expect(renameProblem(document, "name", "$x")).not.toBeNull();
  });
});

describe("new documents", () => {
  it("accepts only JSON objects", () => {
    expect(parseDocumentText('{ "a": 1 }')).toEqual({ ok: true, document: { a: 1 } });
    expect(parseDocumentText("[1]").ok).toBe(false);
    expect(parseDocumentText("{ a: 1 }").ok).toBe(false);
    expect(parseDocumentText("null").ok).toBe(false);
  });

  it("drops only the _id when duplicating", () => {
    expect(withoutId({ _id: 1, a: { _id: 2 }, b: "x" })).toEqual({ a: { _id: 2 }, b: "x" });
  });
});
