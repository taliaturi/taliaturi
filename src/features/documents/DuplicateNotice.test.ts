import { describe, expect, it } from "vitest";
import { readFailure, ServerError } from "../../services/mongoApiService";
import { duplicateFilter } from "./DuplicateNotice";

describe("readFailure", () => {
  it("reads a failure that carries a duplicate", () => {
    const failure = readFailure(
      JSON.stringify({
        message: "Failed to insert the document: Another document already has email",
        duplicate: { index: "email_1", values: { email: "a" }, holder: { $oid: "507f1f77bcf86cd799439011" }, count: null },
      }),
    );

    expect(failure).toBeInstanceOf(ServerError);
    expect(failure.message).toBe("Failed to insert the document: Another document already has email");
    expect(failure.duplicate?.values).toEqual({ email: "a" });
  });

  it("keeps any other text as the message", () => {
    expect(readFailure("Connection not found")).toMatchObject({ message: "Connection not found", duplicate: null });
    expect(readFailure("{ broken").message).toBe("{ broken");
    expect(readFailure('{"other": 1}').message).toBe('{"other": 1}');
  });
});

describe("duplicateFilter", () => {
  it("filters on every value of the index", () => {
    expect(duplicateFilter({ index: "a_1_b_1", values: { a: 1, "b.c": null }, holder: null, count: 3 })).toEqual({
      conditions: [
        { field: "a", operator: "eq", value: 1 },
        { field: "b.c", operator: "eq", value: null },
      ],
      match: "all",
      sort: null,
    });
  });
});
