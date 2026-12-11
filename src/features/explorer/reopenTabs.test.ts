import { describe, expect, it } from "vitest";
import { parseSavedTabs, savedTabs } from "./reopenTabs";
import {
  SHELL_TYPE,
  shellKey,
  tabKey,
  type CollectionTab,
  CONNECTION_TOOLS,
  toolKey,
  TOOL_TYPE,
  type Tool,
} from "./useExplorer";

const tab = (collection: string, extra: Partial<CollectionTab> = {}): CollectionTab => ({
  id: tabKey("c1", "shop", collection),
  connectionId: "c1",
  database: "shop",
  collection: { name: collection, type: "Collection", options: null },
  ...extra,
});

describe("kept tabs", () => {
  it("keep where each tab is, its name and which one is active, never a filter", () => {
    const filtered = tab("orders", {
      title: "Late orders",
      filterRequest: { state: { conditions: [], match: "all", sort: null }, nonce: 1 },
    });
    expect(savedTabs([tab("customers"), filtered], filtered.id)).toEqual([
      { connectionId: "c1", database: "shop", collection: "customers", active: false },
      { connectionId: "c1", database: "shop", collection: "orders", title: "Late orders", active: true },
    ]);
  });

  it("keep a shell, and copies of a tab as one that is active when a copy was", () => {
    const shell: CollectionTab = {
      id: shellKey("c1", "shop"),
      connectionId: "c1",
      database: "shop",
      collection: { name: "Shell", type: SHELL_TYPE, options: null },
    };
    const copy = tab("customers", { id: `${tabKey("c1", "shop", "customers")}\u00012` });
    expect(savedTabs([tab("customers"), copy, shell], copy.id)).toEqual([
      { connectionId: "c1", database: "shop", collection: "customers", active: true },
      { connectionId: "c1", database: "shop", collection: null, active: false },
    ]);
  });

  it("keep a tool, with the database it is about or none for the whole server", () => {
    const tool = (name: Tool, database: string): CollectionTab => ({
      id: toolKey("c1", database, name),
      connectionId: "c1",
      database: CONNECTION_TOOLS.has(name) ? "" : database,
      collection: { name: "a tool", type: TOOL_TYPE, options: null },
      tool: name,
    });
    const stats = tool("stats", "shop");
    expect(savedTabs([stats, tool("performance", "shop")], stats.id)).toEqual([
      { connectionId: "c1", database: "shop", collection: null, tool: "stats", active: true },
      { connectionId: "c1", database: "", collection: null, tool: "performance", active: false },
    ]);
  });

  it("read back only what makes sense", () => {
    expect(parseSavedTabs(null)).toEqual([]);
    expect(parseSavedTabs("not json")).toEqual([]);
    expect(
      parseSavedTabs(
        JSON.stringify([{ connectionId: "c1", database: "shop", collection: "x", active: true }, { x: 1 }]),
      ),
    ).toEqual([{ connectionId: "c1", database: "shop", collection: "x", active: true }]);
    // A tool this version doesn't know is left out.
    expect(
      parseSavedTabs(JSON.stringify([{ connectionId: "c1", database: "", collection: null, tool: "x", active: true }])),
    ).toEqual([]);
  });
});
