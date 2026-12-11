import { useContext, useEffect, useId } from "react";
import { TabIdContext } from "./commands";

// Work that closing would lose, by where it is: a tab's id, or APP for what isn't in a tab.
const APP = "app";
const work = new Map<string, Map<string, string>>();

// Declares work that closing would lose, while `description` says what it is ("an unsaved pipeline"),
// or none while it is null. It belongs to the tab it is shown in, or to the whole window.
export function useUnsavedWork(description: string | null) {
  const tabId = useContext(TabIdContext);
  const scope = tabId ?? APP;
  const source = useId();

  useEffect(() => {
    const entries = work.get(scope) ?? new Map<string, string>();
    if (description) entries.set(source, description);
    else entries.delete(source);
    work.set(scope, entries);
  }, [scope, source, description]);

  useEffect(() => () => void work.get(scope)?.delete(source), [scope, source]);
}

// What closing these tabs would lose, or the whole window's when `tabIds` is absent.
export function unsavedWork(tabIds?: string[]): string[] {
  const scopes = tabIds ?? [...work.keys()];
  return scopes.flatMap((scope) => [...(work.get(scope)?.values() ?? [])]);
}

// "an unsaved pipeline, a copy in progress and an export in progress"
export function describeWork(items: string[]): string {
  const counted = new Map<string, number>();
  items.forEach((item) => counted.set(item, (counted.get(item) ?? 0) + 1));
  const parts = [...counted].map(([item, count]) => (count === 1 ? item : `${item} (${count})`));
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
