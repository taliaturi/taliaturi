import { describe, expect, it } from "vitest";
import { withRecent, type RecentCollection } from "./recentCollections";

const entry = (collection: string, openedAt = 0): RecentCollection => ({
  connectionId: "c1",
  database: "shop",
  collection,
  openedAt,
});

describe("recent collections", () => {
  it("put the latest first, each collection once", () => {
    const list = withRecent(withRecent([entry("a", 1), entry("b", 2)], entry("c", 3)), entry("a", 4));
    expect(list.map((item) => item.collection)).toEqual(["a", "c", "b"]);
    expect(list[0].openedAt).toBe(4);
  });

  it("keep the latest eight", () => {
    let list: RecentCollection[] = [];
    for (let index = 0; index < 10; index++) list = withRecent(list, entry(`c${index}`, index));
    expect(list).toHaveLength(8);
    expect(list[0].collection).toBe("c9");
    expect(list[7].collection).toBe("c2");
  });
});
