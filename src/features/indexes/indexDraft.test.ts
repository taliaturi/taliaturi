import { describe, expect, it } from "vitest";
import {
  defaultIndexName,
  draftDefaultName,
  draftProblem,
  EMPTY_DRAFT,
  formatDuration,
  toNewIndex,
  type IndexDraft,
} from "./indexDraft";

const draft = (changes: Partial<IndexDraft>): IndexDraft => ({ ...EMPTY_DRAFT, ...changes });
const onStatus = draft({ keys: [{ field: "status", kind: "asc" }] });

describe("defaultIndexName", () => {
  it("matches the names MongoDB generates", () => {
    expect(defaultIndexName([{ field: "status", kind: "asc" }, { field: "total", kind: "desc" }])).toBe("status_1_total_-1");
    expect(defaultIndexName([{ field: "body", kind: "text" }, { field: "loc", kind: "2dsphere" }])).toBe(
      "body_text_loc_2dsphere",
    );
  });

  it("ignores rows that are still empty", () => {
    expect(draftDefaultName(draft({ keys: [{ field: " status ", kind: "asc" }, { field: "", kind: "desc" }] }))).toBe("status_1");
  });
});

describe("draftProblem", () => {
  it("accepts a simple index", () => {
    expect(draftProblem(onStatus)).toBeNull();
  });

  it("needs at least one valid field", () => {
    expect(draftProblem(EMPTY_DRAFT)).toMatch(/at least one field/);
    expect(draftProblem(draft({ keys: [{ field: "$where", kind: "asc" }] }))).toMatch(/can't start with \$/);
    expect(
      draftProblem(draft({ keys: [{ field: "a", kind: "asc" }, { field: " a ", kind: "desc" }] })),
    ).toMatch(/listed twice/);
  });

  it("refuses a unique hashed index", () => {
    expect(draftProblem(draft({ keys: [{ field: "a", kind: "hashed" }], unique: true }))).toMatch(/hashed/);
  });

  it("limits expiry to a single plain field with a whole number", () => {
    expect(draftProblem(draft({ ...onStatus, ttl: true }))).toBeNull();
    expect(draftProblem(draft({ ...onStatus, ttl: true, ttlAmount: "1.5" }))).toMatch(/whole number/);
    expect(draftProblem(draft({ ...onStatus, ttl: true, ttlAmount: "" }))).toMatch(/whole number/);
    expect(draftProblem(draft({ keys: [{ field: "a", kind: "text" }], ttl: true }))).toMatch(/single ascending/);
    expect(
      draftProblem(draft({ keys: [{ field: "a", kind: "asc" }, { field: "b", kind: "asc" }], ttl: true })),
    ).toMatch(/single ascending/);
  });

  it("checks the partial filter", () => {
    expect(draftProblem(draft({ ...onStatus, partialFilter: '{ "total": { "$gt": 5 } }' }))).toBeNull();
    expect(draftProblem(draft({ ...onStatus, partialFilter: "{ total: 5 }" }))).toMatch(/not valid JSON/);
    expect(draftProblem(draft({ ...onStatus, partialFilter: "[1]" }))).toMatch(/JSON object/);
    expect(draftProblem(draft({ ...onStatus, sparse: true, partialFilter: '{ "a": 1 }' }))).toMatch(/both sparse and partial/);
    expect(draftProblem(draft({ ...onStatus, sparse: true }))).toBeNull();
  });
});

describe("toNewIndex", () => {
  it("leaves out everything that was not set", () => {
    expect(toNewIndex(draft({ keys: [{ field: " status ", kind: "asc" }, { field: "", kind: "asc" }] }))).toEqual({
      keys: [{ field: "status", kind: "asc" }],
      name: null,
      unique: false,
      sparse: false,
      ttlSeconds: null,
      partialFilter: null,
    });
  });

  it("converts the expiry to seconds and keeps the other options", () => {
    expect(
      toNewIndex(
        draft({
          keys: [{ field: "createdAt", kind: "desc" }],
          name: " expiry ",
          unique: true,
          sparse: true,
          ttl: true,
          ttlAmount: "2",
          ttlUnit: "hours",
          partialFilter: ' { "a": 1 } ',
        }),
      ),
    ).toEqual({
      keys: [{ field: "createdAt", kind: "desc" }],
      name: "expiry",
      unique: true,
      sparse: true,
      ttlSeconds: 7200,
      partialFilter: '{ "a": 1 }',
    });
  });

  it("ignores the expiry time when expiry is off", () => {
    expect(toNewIndex(draft({ ...onStatus, ttl: false, ttlAmount: "9" })).ttlSeconds).toBeNull();
  });
});

describe("formatDuration", () => {
  it.each([
    [0, "0 seconds"],
    [1, "1 second"],
    [90, "90 seconds"],
    [120, "2 minutes"],
    [3600, "1 hour"],
    [86400, "1 day"],
    [604800, "7 days"],
    [90000, "25 hours"],
  ])("%i seconds is %s", (seconds, text) => {
    expect(formatDuration(seconds)).toBe(text);
  });
});
