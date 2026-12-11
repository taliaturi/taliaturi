import { describe, expect, it } from "vitest";
import { checkableKinds, conditionsFor, fieldsToCheck, findingsOf, hasFindings } from "./quality";

const field = (types: [string, number][], empty = 0) => ({
  field: "f",
  types: types.map(([typeName, count]) => ({ typeName, count })),
  empty,
});

describe("data quality", () => {
  it("reads what is missing, null, empty or mixed", () => {
    const findings = findingsOf(
      field(
        [
          ["string", 5],
          ["int", 2],
          ["missing", 3],
          ["null", 1],
        ],
        2,
      ),
    );

    expect(findings).toEqual({ missing: 3, null: 1, empty: 2, mixed: ["string", "int"] });
    expect(hasFindings(findings)).toBe(true);
  });

  it("sees nothing wrong in numbers of different types", () => {
    const findings = findingsOf(
      field([
        ["int", 5],
        ["long", 2],
        ["double", 1],
      ]),
    );

    expect(findings.mixed).toEqual([]);
    expect(hasFindings(findings)).toBe(false);
  });

  it("checks every field but _id, up to a limit", () => {
    expect(fieldsToCheck(["_id", "_id.part", "name", "age", "city"], 2)).toEqual({ fields: ["name", "age"], left: 1 });
  });

  it("shows repeated values through conditions, null included", () => {
    expect(conditionsFor({ email: "a@b.c", team: null })).toEqual([
      { field: "email", operator: "eq", value: "a@b.c" },
      { field: "team", operator: "eq", value: null },
    ]);
  });

  it("checks repeats for ascending and descending keys only", () => {
    expect(checkableKinds(["asc", "desc"])).toBe(true);
    expect(checkableKinds(["asc", "text"])).toBe(false);
    expect(checkableKinds([])).toBe(false);
  });
});
