import { describe, expect, it } from "vitest";
import { describeProfile } from "./ColumnProfile";

describe("a column's profile", () => {
  it("is explained in a few words", () => {
    expect(
      describeProfile({
        path: "email",
        documents: 1000,
        present: 630,
        types: [
          ["string", 600],
          ["null", 30],
        ],
        histogram: null,
        top: [],
        distinct: 598,
      }),
    ).toBe(`In 63% of 1,000 sampled documents · string 95%, null 5% · 598 different values`);
  });
});
