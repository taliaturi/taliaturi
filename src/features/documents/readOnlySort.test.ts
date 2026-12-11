import { describe, expect, it } from "vitest";
import type { EJson } from "../../services/mongoApiService";
import { sortDocuments } from "./readOnlySort";

describe("sorting results already read", () => {
  const documents: { [key: string]: EJson }[] = [
    { _id: 1, total: { $numberInt: "30" }, city: "Rome" },
    { _id: 2, total: 4.5, city: "milan" },
    { _id: 3, city: "Turin" },
    { _id: 4, total: { $numberLong: "100" }, city: "Rome" },
  ];
  const ids = (sorted: typeof documents) => sorted.map((document) => document._id);

  it("orders numbers of every type by value, missing ones first", () => {
    expect(ids(sortDocuments(documents, { field: "total", direction: 1 }))).toEqual([3, 2, 1, 4]);
    expect(ids(sortDocuments(documents, { field: "total", direction: -1 }))).toEqual([4, 1, 2, 3]);
  });

  it("orders text without regard to case and keeps ties in their order", () => {
    expect(ids(sortDocuments(documents, { field: "city", direction: 1 }))).toEqual([2, 1, 4, 3]);
  });

  it("leaves them as they are without a sort", () => {
    expect(sortDocuments(documents, null)).toBe(documents);
  });
});
