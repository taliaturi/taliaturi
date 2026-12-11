import { describe, expect, it } from "vitest";
import { databaseNameProblem, databaseNameSyntaxProblem, suggestedCopyName } from "./databaseName";

describe("databaseNameProblem", () => {
  const existing = ["admin", "Shop"];

  it("accepts a new, well-formed name", () => {
    expect(databaseNameProblem("shop_copy", existing)).toBeNull();
    expect(databaseNameProblem("  shop-2026  ", existing)).toBeNull();
  });

  it("refuses an empty or over-long name", () => {
    expect(databaseNameProblem("   ", existing)).toMatch(/Enter a database name/);
    expect(databaseNameProblem("x".repeat(64), existing)).toMatch(/at most 63/);
    expect(databaseNameProblem("x".repeat(63), existing)).toBeNull();
  });

  it.each(["a.b", "a b", "a/b", "a\\b", "a$b", 'a"b', "a:b", "a*b", "a?b", "a\tb"])("refuses %j", (name) => {
    expect(databaseNameProblem(name, existing)).toMatch(/can't contain/);
  });

  it("refuses a name that exists, whatever its case", () => {
    expect(databaseNameProblem("shop", existing)).toMatch(/already exists/);
    expect(databaseNameProblem("ADMIN", existing)).toMatch(/already exists/);
  });
});

describe("databaseNameSyntaxProblem", () => {
  it("checks the form of a name, not whether it is taken", () => {
    expect(databaseNameSyntaxProblem("shop")).toBeNull();
    expect(databaseNameSyntaxProblem("")).toMatch(/Enter a database name/);
    expect(databaseNameSyntaxProblem("a.b")).toMatch(/can't contain/);
  });
});

describe("suggestedCopyName", () => {
  it("proposes the first free name", () => {
    expect(suggestedCopyName("shop", ["shop"])).toBe("shop_copy");
    expect(suggestedCopyName("shop", ["shop", "Shop_Copy"])).toBe("shop_copy2");
    expect(suggestedCopyName("shop", ["shop", "shop_copy", "shop_copy2"])).toBe("shop_copy3");
  });

  it("always proposes a valid name", () => {
    const source = "x".repeat(63);
    const suggestion = suggestedCopyName(source, [source]);

    expect(databaseNameProblem(suggestion, [source])).toBeNull();
  });
});
