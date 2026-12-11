import type { CollectionTab } from "./useExplorer";

// What can be done to the open tabs, as changes to the list and the active one.

export interface Tabs {
  tabs: CollectionTab[];
  activeId: string | null;
}

// Whether a tab shows a collection: its own tab or a copy of it. A shell's or a tool's tab never does, whatever
// it is called: their ids hold a "\0", which no collection's does.
export const isTabOf = (tab: CollectionTab, connectionId: string, database: string, collection: string) =>
  tab.connectionId === connectionId &&
  tab.database === database &&
  tab.collection.name === collection &&
  !tab.id.includes("\0");

// The name a tab shows: the one given to it, or its collection's.
export const tabTitle = (tab: CollectionTab) => tab.title ?? tab.collection.name;

// A second tab on the same collection, right after it, with work of its own.
export function duplicateTab(state: Tabs, id: string, copy: number): Tabs {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return state;
  const original = state.tabs[index];
  const sameCollection = state.tabs.filter((tab) =>
    isTabOf(tab, original.connectionId, original.database, original.collection.name),
  ).length;

  // Collection names can't contain "\u0001", so the copy's id is its own.
  const duplicate: CollectionTab = {
    id: `${original.id}\u0001${copy}`,
    connectionId: original.connectionId,
    database: original.database,
    collection: original.collection,
    ...(original.tool ? { tool: original.tool } : {}),
    title: `${tabTitle(original)} (${sameCollection + 1})`,
  };
  const tabs = [...state.tabs];
  tabs.splice(index + 1, 0, duplicate);
  return { tabs, activeId: duplicate.id };
}

// Gives a tab a name; an empty one gives back its collection's.
export function renameTab(state: Tabs, id: string, title: string): Tabs {
  const name = title.trim();
  return {
    ...state,
    tabs: state.tabs.map((tab) => {
      if (tab.id !== id) return tab;
      const { title: _old, ...rest } = tab;
      return name && name !== tab.collection.name ? { ...rest, title: name } : rest;
    }),
  };
}

export function closeOtherTabs(state: Tabs, id: string): Tabs {
  const kept = state.tabs.filter((tab) => tab.id === id);
  return kept.length > 0 ? { tabs: kept, activeId: id } : state;
}

export function closeTabsToTheRight(state: Tabs, id: string): Tabs {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return state;
  const tabs = state.tabs.slice(0, index + 1);
  return { tabs, activeId: tabs.some((tab) => tab.id === state.activeId) ? state.activeId : id };
}

// After a collection is renamed, its tabs show it under the new name. `from` and `to` are the ids
// its tabs start with before and after; copies of a tab keep their own suffix.
export function retargetTabs(
  state: Tabs,
  connectionId: string,
  database: string,
  collection: string,
  newName: string,
  ids: { from: string; to: string },
): Tabs {
  const moved = (id: string) => (id === ids.from || id.startsWith(`${ids.from}\u0001`) ? ids.to + id.slice(ids.from.length) : id);

  return {
    tabs: state.tabs.map((tab) =>
      isTabOf(tab, connectionId, database, collection)
        ? { ...tab, id: moved(tab.id), collection: { ...tab.collection, name: newName } }
        : tab,
    ),
    activeId: state.activeId === null ? null : moved(state.activeId),
  };
}
