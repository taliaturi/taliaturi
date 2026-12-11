import { describe, expect, it } from "vitest";
import { formatShell, parseShell, ShellSyntaxError } from "./shellSyntax";

describe("shell syntax", () => {
  it("reads what people type in mongosh", () => {
    expect(
      parseShell(`{
        // orders of the year
        status: 'paid', "total": { $gte: 100.5 }, tags: ["a", 'b',],
        _id: ObjectId("65A000000000000000000001"),
        at: { $gte: ISODate("2026-01-01T00:00:00Z") },
        name: /^ada/i, big: 9007199254740993, n: -3, ok: true, gone: null,
      }`),
    ).toEqual({
      status: "paid",
      total: { $gte: 100.5 },
      tags: ["a", "b"],
      _id: { $oid: "65a000000000000000000001" },
      at: { $gte: { $date: { $numberLong: "1767225600000" } } },
      name: { $regularExpression: { pattern: "^ada", options: "i" } },
      big: { $numberLong: "9007199254740993" },
      n: -3,
      ok: true,
      gone: null,
    });
  });

  it("reads the typed values of the shell", () => {
    expect(parseShell("NumberLong(5)")).toEqual({ $numberLong: "5" });
    expect(parseShell("NumberInt('7')")).toEqual({ $numberInt: "7" });
    expect(parseShell('NumberDecimal("1.10")')).toEqual({ $numberDecimal: "1.10" });
    expect(parseShell('new Date("2026-10-18")')).toEqual({ $date: { $numberLong: "1792281600000" } });
    expect(parseShell("Timestamp(1, 2)")).toEqual({ $timestamp: { t: 1, i: 2 } });
    expect(parseShell("[MinKey, MaxKey()]")).toEqual([{ $minKey: 1 }, { $maxKey: 1 }]);
    expect(parseShell('"tab\\there \\u00e8"')).toBe("tab\there è");
    expect(parseShell("/a\\/b[/]c/")).toEqual({ $regularExpression: { pattern: "a\\/b[/]c", options: "" } });
  });

  it("says where the text goes wrong", () => {
    const failure = (text: string) => {
      try {
        parseShell(text);
      } catch (error) {
        return error instanceof ShellSyntaxError ? error.message : String(error);
      }
      return "no error";
    };

    expect(failure("{ status: paid }")).toBe("paid is not a value: put text in quotes (line 1, column 11)");
    expect(failure("{ a: 1\n  b: 2 }")).toBe("Expected } (line 2, column 3)");
    expect(failure("{ a: 1, a: 2 }")).toBe("a is written twice (line 1, column 9)");
    expect(failure('ObjectId("123")')).toContain("24 hexadecimal");
    expect(failure("{ a: 'open }")).toContain("never closed");
    expect(failure("[1, 2")).toBe("Expected ] before the end (line 1, column 6)");
    expect(failure("{} {}")).toContain("Unexpected text");
    expect(failure("Code('x')")).toContain("not something Taliaturi can read");
  });

  it("writes values back the way it reads them", () => {
    const value = {
      $match: { status: "paid", _id: { $oid: "65a000000000000000000001" }, "a.b": { $numberLong: "5" } },
    };
    const written = formatShell(value);

    expect(written).toBe(
      '{\n  $match: {\n    status: "paid",\n    _id: ObjectId("65a000000000000000000001"),\n    "a.b": NumberLong("5")\n  }\n}',
    );
    expect(parseShell(written)).toEqual(value);
    expect(formatShell({ $limit: 10 })).toBe("{ $limit: 10 }");
    expect(formatShell({ at: { $date: { $numberLong: "0" } } })).toBe('{ at: ISODate("1970-01-01T00:00:00.000Z") }');
  });
});
