import { describe, expect, it } from "vitest";
import {
  columnFields,
  EMPTY_LAYOUT,
  hideColumn,
  MAX_WIDTH,
  moveColumn,
  parseLayout,
  setPinned,
  setWidth,
  showColumn,
  tableFields,
  topLevelFields,
  valueAt,
  visibleColumns,
} from "./columns";

const top = ["_id", "name", "age", "address"];

describe("visibleColumns", () => {
  it("shows the top-level fields when nothing was chosen", () => {
    expect(visibleColumns(EMPTY_LAYOUT, top)).toEqual(top);
  });

  it("puts ordered columns first, then new fields, without the hidden ones", () => {
    const layout = { ...EMPTY_LAYOUT, order: ["age", "address.city", "_id"], hidden: ["_id"] };
    expect(visibleColumns(layout, top)).toEqual(["age", "address.city", "name", "address"]);
  });

  it("puts pinned columns first", () => {
    const layout = setPinned(setPinned(EMPTY_LAYOUT, "age", true), "name", true);
    expect(visibleColumns(layout, top)).toEqual(["age", "name", "_id", "address"]);
  });
});

describe("layout changes", () => {
  it("moves a column before another, or to the end", () => {
    const moved = moveColumn(EMPTY_LAYOUT, top, "address", "name");
    expect(visibleColumns(moved, top)).toEqual(["_id", "address", "name", "age"]);
    expect(visibleColumns(moveColumn(moved, visibleColumns(moved, top), "_id", null), top)).toEqual([
      "address",
      "name",
      "age",
      "_id",
    ]);
  });

  it("remembers a hidden column while moving the others", () => {
    const hidden = hideColumn({ ...EMPTY_LAYOUT, order: ["name", "age"] }, "age");
    const moved = moveColumn(hidden, visibleColumns(hidden, top), "address", "name");
    expect(moved.order).toContain("age");
    expect(visibleColumns(showColumn(moved, visibleColumns(moved, top), "age"), top)).toEqual([
      "address",
      "name",
      "_id",
      "age",
    ]);
  });

  it("unpins a column it hides and adds a nested field it shows", () => {
    const layout = hideColumn(setPinned(EMPTY_LAYOUT, "name", true), "name");
    expect(layout.pinned).toEqual([]);
    const visible = visibleColumns(layout, top);
    expect(visibleColumns(showColumn(layout, visible, "address.city"), top)).toEqual(["_id", "age", "address", "address.city"]);
    expect(visibleColumns(showColumn(layout, visible, "name"), top)).toEqual(top);
  });

  it("keeps widths within limits and forgets them on reset", () => {
    expect(setWidth(EMPTY_LAYOUT, "name", 5000).widths.name).toBe(MAX_WIDTH);
    expect(setWidth(setWidth(EMPTY_LAYOUT, "name", 200), "name", null).widths).toEqual({});
  });
});

describe("fields", () => {
  it("lists top-level fields in the order they first appear", () => {
    expect(topLevelFields([{ a: 1, b: 2 }, { c: 3, a: 4 }])).toEqual(["a", "b", "c"]);
  });

  it("keeps the collection's fields as columns when the page lacks them", () => {
    const fields = [
      { path: "_id", types: ["ObjectId"] },
      { path: "name", types: ["String"] },
      { path: "address", types: ["Object"] },
      { path: "address.city", types: ["String"] },
    ];
    expect(tableFields(fields, [{ _id: 1, boolValue: true }])).toEqual(["_id", "name", "address", "boolValue"]);
  });

  it("offers fields reached through objects, not through arrays", () => {
    const fields = [
      { path: "address", types: ["Object"] },
      { path: "address.city", types: ["String"] },
      { path: "lines", types: ["Array"] },
      { path: "lines.qty", types: ["Int32"] },
    ];
    expect(columnFields(fields)).toEqual(["address", "address.city", "lines"]);
  });

  it("reads values at nested paths", () => {
    const document = { address: { city: "Rome" }, id: { $oid: "507f1f77bcf86cd799439011" }, list: [{ a: 1 }] };
    expect(valueAt(document, "address.city")).toBe("Rome");
    expect(valueAt(document, "address.zip")).toBeUndefined();
    expect(valueAt(document, "id.$oid")).toBeUndefined();
    expect(valueAt(document, "list.a")).toBeUndefined();
  });
});

describe("parseLayout", () => {
  it("reads what was stored and ignores anything else", () => {
    expect(parseLayout(null)).toEqual(EMPTY_LAYOUT);
    expect(parseLayout("not json")).toEqual(EMPTY_LAYOUT);
    expect(parseLayout('{"order":["a",3],"pinned":"x","widths":{"a":120,"b":"wide"}}')).toEqual({
      order: ["a"],
      hidden: [],
      pinned: [],
      widths: { a: 120 },
    });
  });
});
