import { describe, expect, it } from "vitest";
import {
  closeOtherTabs,
  closeTabsToTheRight,
  duplicateTab,
  isTabOf,
  renameTab,
  retargetTabs,
  tabTitle,
  type Tabs,
} from "./tabActions";
import type { CollectionTab } from "./useExplorer";

const tab = (name: string, changes: Partial<CollectionTab> = {}): CollectionTab => ({
  id: `c1/shop/${name}`,
  connectionId: "c1",
  database: "shop",
  collection: { name, type: "Collection", options: null },
  ...changes,
});

const state: Tabs = { tabs: [tab("orders"), tab("people"), tab("logs")], activeId: "c1/shop/people" };
const ids = (next: Tabs) => next.tabs.map((entry) => entry.id);

describe("tab actions", () => {
  it("never take a shell or a tool for a collection of the same name", () => {
    expect(isTabOf(tab("Shell"), "c1", "shop", "Shell")).toBe(true);
    expect(isTabOf(tab("Shell", { id: "c1/shop/\0shell" }), "c1", "shop", "Shell")).toBe(false);
    expect(isTabOf(tab("Statistics", { id: "c1/shop/\0stats", tool: "stats" }), "c1", "shop", "Statistics")).toBe(false);
  });

  it("duplicate a tool's tab as the same tool", () => {
    const stats = tab("Statistics · shop", { id: "c1/shop/\0stats", tool: "stats" });
    const { tabs } = duplicateTab({ tabs: [stats], activeId: stats.id }, stats.id, 1);
    expect(tabs[1].tool).toBe("stats");
  });

  it("duplicate a tab next to it, with a name of its own", () => {
    const once = duplicateTab(state, "c1/shop/orders", 1);
    expect(ids(once)).toEqual(["c1/shop/orders", "c1/shop/orders\u00011", "c1/shop/people", "c1/shop/logs"]);
    expect(once.activeId).toBe("c1/shop/orders\u00011");
    expect(tabTitle(once.tabs[1])).toBe("orders (2)");
    expect(isTabOf(once.tabs[1], "c1", "shop", "orders")).toBe(true);
    expect(tabTitle(duplicateTab(once, "c1/shop/orders\u00011", 2).tabs[2])).toBe("orders (2) (3)");
    expect(duplicateTab(state, "missing", 1)).toBe(state);
  });

  it("follow a renamed collection, copies of its tab included", () => {
    const copied = duplicateTab(state, "c1/shop/people", 1);
    const moved = retargetTabs(copied, "c1", "shop", "people", "customers", {
      from: "c1/shop/people",
      to: "c1/shop/customers",
    });
    expect(ids(moved)).toEqual(["c1/shop/orders", "c1/shop/customers", "c1/shop/customers1", "c1/shop/logs"]);
    expect(moved.activeId).toBe("c1/shop/customers1");
    expect(moved.tabs[1].collection.name).toBe("customers");
    expect(tabTitle(moved.tabs[2])).toBe("people (2)");
    expect(retargetTabs(state, "c1", "shop", "orders", "sales", { from: "c1/shop/orders", to: "c1/shop/sales" }).activeId).toBe(
      "c1/shop/people",
    );
  });

  it("rename a tab, and give back the collection's name when emptied", () => {
    const named = renameTab(state, "c1/shop/people", "  Customers ");
    expect(tabTitle(named.tabs[1])).toBe("Customers");
    expect(named.tabs[1]).toHaveProperty("title", "Customers");
    expect(renameTab(named, "c1/shop/people", "").tabs[1]).not.toHaveProperty("title");
    expect(renameTab(named, "c1/shop/people", "people").tabs[1]).not.toHaveProperty("title");
  });

  it("close the others, or those to the right", () => {
    expect(closeOtherTabs(state, "c1/shop/logs")).toEqual({ tabs: [state.tabs[2]], activeId: "c1/shop/logs" });
    expect(closeTabsToTheRight(state, "c1/shop/people")).toEqual({
      tabs: state.tabs.slice(0, 2),
      activeId: "c1/shop/people",
    });
    // The active tab closed: the one asked for becomes active.
    expect(closeTabsToTheRight(state, "c1/shop/orders").activeId).toBe("c1/shop/orders");
  });
});
