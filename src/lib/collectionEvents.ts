import { useEffect, useRef } from "react";

// Lets the parts of the window that show the same collection know that its documents changed,
// for instance when a change is undone from its history while its documents are on screen.

// What changed: the collection's documents, or the filters saved for it.
export type ChangeKind = "documents" | "filters";

const eventName = (kind: ChangeKind) => `taliaturi:collection-${kind}-changed`;

export interface CollectionRef {
  connectionId: string;
  database: string;
  collection: string;
}

interface Detail extends CollectionRef {
  // Who made the change, so that it can ignore its own announcements.
  source: string;
}

const same = (a: CollectionRef, b: CollectionRef) =>
  a.connectionId === b.connectionId && a.database === b.database && a.collection === b.collection;

export function announceChange(ref: CollectionRef, source: string, kind: ChangeKind = "documents") {
  window.dispatchEvent(new CustomEvent<Detail>(eventName(kind), { detail: { ...ref, source } }));
}

// Calls `onChange` when another part of the window announces a change to the collection.
export function useCollectionChanges(
  ref: CollectionRef,
  source: string,
  onChange: () => void,
  kind: ChangeKind = "documents",
) {
  const latest = useRef(onChange);
  latest.current = onChange;

  const { connectionId, database, collection } = ref;

  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<Detail>).detail;
      if (detail.source !== source && same(detail, { connectionId, database, collection })) latest.current();
    };

    window.addEventListener(eventName(kind), listener);
    return () => window.removeEventListener(eventName(kind), listener);
  }, [connectionId, database, collection, source, kind]);
}

// Calls `onChange` with the collection whenever the documents of any collection are announced as changed.
export function useAnyCollectionChanges(onChange: (ref: CollectionRef) => void) {
  const latest = useRef(onChange);
  latest.current = onChange;

  useEffect(() => {
    const listener = (event: Event) => latest.current((event as CustomEvent<Detail>).detail);
    window.addEventListener(eventName("documents"), listener);
    return () => window.removeEventListener(eventName("documents"), listener);
  }, []);
}
