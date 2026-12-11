import { describe, expect, it } from "vitest";
import type { CollectionSchema } from "../../services/mongoApiService";
import { fromValidator, newRule, rulesProblem, suggestRules, toValidator, type FieldRule } from "./validationRules";

const rule = (field: string, changes: Partial<FieldRule> = {}): FieldRule => ({ ...newRule(field), ...changes });
const withoutIds = (rules: FieldRule[] | null) => rules?.map(({ id: _id, ...rest }) => rest);

describe("validation rules", () => {
  it("become a $jsonSchema, nested for fields inside documents", () => {
    const validator = toValidator([
      rule("email", { required: true, types: ["string"], pattern: "^\\S+@\\S+$", maxLength: "200" }),
      rule("age", { types: ["int", "long"], minimum: "0", maximum: "150" }),
      rule("status", { allowed: "new\npaid\n" }),
      rule("level", { allowed: "1\n2" }),
      rule("address.city", { required: true, types: ["string"], description: "Where they live" }),
    ]);

    expect(validator).toEqual({
      $jsonSchema: {
        bsonType: "object",
        properties: {
          email: { bsonType: "string", maxLength: 200, pattern: "^\\S+@\\S+$" },
          age: { bsonType: ["int", "long"], minimum: 0, maximum: 150 },
          status: { enum: ["new", "paid"] },
          level: { enum: [1, 2] },
          address: {
            bsonType: "object",
            properties: { city: { bsonType: "string", description: "Where they live" } },
            required: ["city"],
          },
        },
        required: ["email"],
      },
    });
  });

  it("are read back from a $jsonSchema", () => {
    const rules = [
      rule("email", { required: true, types: ["string"], maxLength: "200" }),
      rule("address", { types: ["object"], required: true }),
      rule("address.city", { types: ["string"], allowed: "Rome\nMilan" }),
    ];
    expect(withoutIds(fromValidator(toValidator(rules)))).toEqual(withoutIds(rules));
    expect(fromValidator(null)).toEqual([]);
    expect(withoutIds(fromValidator({ $jsonSchema: { required: ["name"] } }))).toEqual(
      withoutIds([rule("name", { required: true })]),
    );
  });

  it("leave validators they can't express as text", () => {
    expect(fromValidator({ total: { $type: "number" } })).toBeNull();
    expect(fromValidator({ $jsonSchema: { properties: { a: { oneOf: [] } } } })).toBeNull();
    expect(fromValidator({ $jsonSchema: { additionalProperties: false } })).toBeNull();
  });

  it("say what is wrong", () => {
    expect(rulesProblem([rule("a"), rule("b")])).toBeNull();
    expect(rulesProblem([rule(" ")])).toBe("Every rule needs a field");
    expect(rulesProblem([rule("a"), rule("a")])).toBe("a has two rules");
    expect(rulesProblem([rule("a..b")])).toBe("a..b is not a field name");
    expect(rulesProblem([rule("a", { minimum: "x" })])).toBe("The smallest value of a is not a number");
    expect(rulesProblem([rule("a", { maxLength: "2.5" })])).toBe("The longest text of a is not a whole number");
    expect(rulesProblem([rule("a", { pattern: "(" })])).toBe("The pattern of a is not a regular expression");
  });

  it("are proposed from the documents", () => {
    const schema = {
      documents: 10,
      sampled: false,
      truncated: false,
      fields: [
        { path: "_id", depth: 0, documents: 10, types: [["objectId", 10]] },
        { path: "name", depth: 0, documents: 10, types: [["string", 10]] },
        {
          path: "age",
          depth: 0,
          documents: 7,
          types: [
            ["int", 6],
            ["double", 1],
          ],
        },
        { path: "address.city", depth: 1, documents: 5, types: [["string", 5]] },
      ],
    } as unknown as CollectionSchema;

    expect(suggestRules(schema).map(({ field, required, types }) => [field, required, types])).toEqual([
      ["name", true, ["string"]],
      ["age", false, ["int", "double"]],
    ]);
  });
});
