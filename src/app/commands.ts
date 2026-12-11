import { createContext, useContext, useEffect, type ReactNode } from "react";

// A command of the open tab, offered in the command palette and, with a shortcut, from the keyboard.
export interface TabCommand {
  id: string;
  label: string;
  // Extra words it is found by.
  keywords?: string;
  icon: ReactNode;
  // As shown, e.g. "F5"; the keys themselves are handled by the application.
  shortcut?: string;
  // The section of the collection it belongs to: it is shown before the command runs.
  section?: string;
  run: () => void;
}

// What a tab tells about itself: the section on screen, and how to show another one.
interface TabState {
  section: string;
  reveal: (section: string) => void;
}

// Kept outside React: the palette reads it when it opens, and the latest render of each view
// leaves its commands here, so they always act on what the view shows.
const tabs = new Map<string, TabState>();
const commands = new Map<string, Map<string, TabCommand[]>>();

export const TabIdContext = createContext<string | null>(null);

export function useTabState(tabId: string, state: TabState) {
  useEffect(() => {
    tabs.set(tabId, state);
  });
  useEffect(() => () => void tabs.delete(tabId), [tabId]);
}

// Registers the commands of a part of the tab (`source`), replacing those of its previous render.
// The tab is the one of the view's context, or `ownTabId` for the view that provides it.
export function useTabCommands(source: string, list: TabCommand[], ownTabId?: string) {
  const contextTabId = useContext(TabIdContext);
  const tabId = ownTabId ?? contextTabId;

  useEffect(() => {
    if (!tabId) return;
    const sources = commands.get(tabId) ?? new Map<string, TabCommand[]>();
    sources.set(source, list);
    commands.set(tabId, sources);
  });
  useEffect(
    () => () => {
      if (tabId) commands.get(tabId)?.delete(source);
    },
    [tabId, source],
  );
}

// The commands of a tab, each showing its section before it runs.
export function tabCommands(tabId: string | null): TabCommand[] {
  if (!tabId) return [];
  const state = tabs.get(tabId);

  return [...(commands.get(tabId)?.values() ?? [])].flat().map((command) => ({
    ...command,
    run: () => {
      if (command.section && state && state.section !== command.section) state.reveal(command.section);
      command.run();
    },
  }));
}

// Runs the command with this shortcut of the section on screen; false when there is none.
export function runShortcut(tabId: string | null, shortcut: string): boolean {
  if (!tabId) return false;
  const section = tabs.get(tabId)?.section;
  const command = [...(commands.get(tabId)?.values() ?? [])]
    .flat()
    .find((candidate) => candidate.shortcut === shortcut && (!candidate.section || candidate.section === section));

  command?.run();
  return command !== undefined;
}
