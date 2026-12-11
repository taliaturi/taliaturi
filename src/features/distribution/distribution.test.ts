import { describe, expect, it } from "vitest";
import { hasRange, mixedTypes, onlyNumbers, share, typeLabel } from "./distribution";

const type = (typeName: string, count = 1) => ({ typeName, count, min: null, max: null });

describe("distribution", () => {
  it("names the types as people know them", () => {
    expect(typeLabel("long")).toBe("Int64");
    expect(typeLabel("missing")).toBe("Missing");
    expect(typeLabel("somethingNew")).toBe("somethingNew");
  });

  it("finds mixed types, leaving out missing and null", () => {
    expect(mixedTypes([type("string"), type("missing"), type("null")])).toEqual([]);
    expect(mixedTypes([type("string"), type("int"), type("missing")])).toEqual(["string", "int"]);
    expect(onlyNumbers(["int", "long", "double"])).toBe(true);
    expect(onlyNumbers(["int", "string"])).toBe(false);
  });

  it("offers a range for numbers and dates only", () => {
    expect(hasRange("decimal")).toBe(true);
    expect(hasRange("date")).toBe(true);
    expect(hasRange("string")).toBe(false);
  });

  it("rounds shares without hiding small or missing parts", () => {
    expect(share(1, 4)).toBe("25%");
    expect(share(1, 1000)).toBe("<1%");
    expect(share(999, 1000)).toBe(">99%");
    expect(share(5, 5)).toBe("100%");
    expect(share(0, 5)).toBe("0%");
    expect(share(3, 0)).toBe("0%");
  });
});
