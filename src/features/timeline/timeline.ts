import type { Change, EJson } from "../../services/mongoApiService";
import { sameValue, valueAt } from "../documents/edit";

// A document's past, rebuilt from what is known to have happened to it: the changes made in Taliaturi (with
// their undos and redos) and the changes seen while its collection was watched, whoever made them.
//
// Between two events the document is in a state. The latest is read from the server; the others are worked out
// from it, going back through the changes that say what they replaced, and from the events that recorded the
// whole document. A state may stay unknown, or be only approximate when something changed it out of sight: then
// a gap is marked where that happened.

export type Doc = { [key: string]: EJson };

// What an event did to the document. `undefined` is "not known"; for a field, "not there".
export type Step =
  | { kind: "field"; path: string; before: EJson | undefined; after: EJson | undefined }
  | { kind: "rename"; from: string; to: string; value: EJson }
  // The whole document before and after; null when there was none (before an insert, after a delete).
  | { kind: "whole"; before: Doc | null | undefined; after: Doc | null | undefined }
  // Seen while watching: what it became, and which fields changed.
  | { kind: "seen"; operation: string; after: Doc | null; updated: string[]; removed: string[] };

export type Origin = "here" | "undo" | "redo" | "elsewhere";

export interface TimelineEvent {
  at: number;
  origin: Origin;
  step: Step;
  // The change made in Taliaturi, for those made, undone or made again here.
  changeId?: string;
}

// The document between two events: null when there was no document.
export interface State {
  document: Doc | null;
  // False when something out of sight may have changed fields this doesn't know about.
  exact: boolean;
  // Fields whose value at this moment isn't known: left out of `document`, which doesn't say they weren't there.
  unknown?: string[];
}

// The unknown fields that remain once `path` is known again.
const stillUnknown = (state: State, path: string) => {
  const unknown = (state.unknown ?? []).filter((other) => other !== path);
  return unknown.length > 0 ? { unknown } : {};
};

export interface Timeline {
  // Oldest first.
  events: TimelineEvent[];
  // states[k] is the document after events[k - 1] and before events[k]: states[0] before everything known,
  // states[events.length] now. Undefined where it can't be told.
  states: (State | undefined)[];
  // gaps[k]: the document changed out of sight after events[k], before the next one (or before now, for the last).
  gaps: boolean[];
}

export interface DocumentHistory {
  changes: Change[];
  reversals: { changeId: string; at: number; redo: boolean }[];
  observed: {
    at: number;
    operation: string;
    fullDocument: EJson | null;
    updatedFields: EJson | null;
    removedFields: string[];
  }[];
}

// A change seen while watching within this long of one made here is that same change, seen coming back.
const SAME_CHANGE_WITHIN = 5000;

const isDoc = (value: EJson | null | undefined): value is Doc =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const asDoc = (value: EJson | null | undefined): Doc | null | undefined =>
  value === undefined ? undefined : value === null ? null : isDoc(value) ? value : undefined;

function stepOf(change: Change): Step {
  const before = change.before ?? undefined;
  const after = change.after ?? undefined;
  const path = change.path ?? "";

  switch (change.kind) {
    case "setValue":
      return { kind: "field", path, before, after };
    case "removeField":
      return { kind: "field", path, before, after: undefined };
    case "addField":
      return { kind: "field", path, before: undefined, after };
    case "renameField":
      return { kind: "rename", from: path, to: change.to ?? path, value: change.after ?? null };
    case "insertDocument":
      return { kind: "whole", before: null, after: asDoc(change.after) };
    case "deleteDocument":
      return { kind: "whole", before: asDoc(change.before), after: null };
    case "replaceDocument":
    case "bulkChange":
      // A bulk change that left the document out has no "after" for it: what it did there isn't known.
      return {
        kind: "whole",
        before: asDoc(change.before),
        after: change.after === null ? undefined : asDoc(change.after),
      };
  }
}

function inverseOf(step: Step): Step {
  switch (step.kind) {
    case "field":
      return { ...step, before: step.after, after: step.before };
    case "rename":
      return { ...step, from: step.to, to: step.from };
    case "whole":
      return { kind: "whole", before: step.after, after: step.before };
    case "seen":
      return step;
  }
}

// Every event, oldest first.
export function eventsOf(history: DocumentHistory): TimelineEvent[] {
  const here: TimelineEvent[] = [];
  for (const change of history.changes) {
    const step = stepOf(change);
    here.push({ at: change.at, origin: "here", step, changeId: change.id });
    for (const reversal of history.reversals.filter((reversal) => reversal.changeId === change.id)) {
      here.push({
        at: reversal.at,
        origin: reversal.redo ? "redo" : "undo",
        step: reversal.redo ? step : inverseOf(step),
        changeId: change.id,
      });
    }
  }

  const elsewhere: TimelineEvent[] = history.observed
    // Taliaturi's own changes are seen too while watching: they are already there.
    .filter((seen) => !here.some((event) => Math.abs(event.at - seen.at) <= SAME_CHANGE_WITHIN))
    .map((seen) => ({
      at: seen.at,
      origin: "elsewhere" as const,
      step: {
        kind: "seen" as const,
        operation: seen.operation,
        after: seen.operation === "delete" ? null : (asDoc(seen.fullDocument) ?? null),
        updated: isDoc(seen.updatedFields) ? Object.keys(seen.updatedFields) : [],
        removed: seen.removedFields,
      },
    }));

  return [...here, ...elsewhere].sort((a, b) => a.at - b.at);
}

// Copies of documents with a value set or taken out at a dotted location, array indexes included.
function withValue(document: Doc, path: string, value: EJson | undefined): Doc | null {
  const copy = structuredClone(document);
  const segments = path.split(".");
  let current: EJson = copy;

  for (const segment of segments.slice(0, -1)) {
    const next: EJson | undefined = Array.isArray(current)
      ? current[Number(segment)]
      : isDoc(current)
        ? current[segment]
        : undefined;
    if (next === undefined) {
      if (value === undefined) return copy;
      if (!isDoc(current)) return null;
      current[segment] = {};
      current = current[segment];
    } else {
      current = next;
    }
  }

  const last = segments[segments.length - 1];
  if (Array.isArray(current)) {
    const index = Number(last);
    if (value === undefined) current.splice(index, 1);
    else current[index] = value;
  } else if (isDoc(current)) {
    if (value === undefined) delete current[last];
    else current[last] = value;
  } else {
    return null;
  }
  return copy;
}

const sameAt = (document: Doc, path: string, value: EJson | undefined) => {
  const found = valueAt(document, path);
  return value === undefined ? found === undefined : found !== undefined && sameValue(found, value);
};

const sameDocument = (a: Doc | null, b: Doc | null) => (a === null || b === null ? a === b : sameValue(a, b));

// Whether the state after an event agrees with what the event says it left.
function agrees(step: Step, after: Doc | null): boolean {
  switch (step.kind) {
    case "field":
      return after !== null && sameAt(after, step.path, step.after);
    case "rename":
      return after !== null && sameAt(after, step.to, step.value) && valueAt(after, step.from) === undefined;
    case "whole":
      return step.after === undefined || sameDocument(after, step.after);
    case "seen":
      return sameDocument(after, step.after);
  }
}

// The state before an event, from the state after it; undefined when the event doesn't say what it replaced.
// What an earlier event left at a field, looking back from the newest: the value, "absent", or undefined when
// none of them says.
type Recalled = { value: EJson | undefined } | undefined;

function recall(earlier: TimelineEvent[], path: string): Recalled {
  for (const { step } of [...earlier].reverse()) {
    if (step.kind === "field" && step.path === path) return { value: step.after };
    if (step.kind === "rename" && step.to === path) return { value: step.value };
    if (step.kind === "rename" && step.from === path) return { value: undefined };
    const whole = step.kind === "whole" ? step.after : step.kind === "seen" ? step.after : undefined;
    if (whole !== undefined) return { value: whole === null ? undefined : valueAt(whole, path) };
  }
  return undefined;
}

function before(step: Step, after: State, earlier: TimelineEvent[]): State | undefined {
  const exact = after.exact && agrees(step, after.document);
  switch (step.kind) {
    case "field": {
      if (after.document === null) return undefined;
      const document = withValue(after.document, step.path, step.before);
      return document ? { document, exact, ...stillUnknown(after, step.path) } : undefined;
    }
    case "rename": {
      if (after.document === null) return undefined;
      const moved = withValue(after.document, step.to, undefined);
      const document = moved && withValue(moved, step.from, step.value);
      return document ? { document, exact, ...stillUnknown(after, step.from) } : undefined;
    }
    case "whole":
      return step.before === undefined ? undefined : { document: step.before, exact: true };
    case "seen": {
      if (step.operation === "insert") return { document: null, exact: true };
      if (step.operation !== "update" || after.document === null) return undefined;
      // An update seen doesn't say what it replaced: the earlier events that touched those fields do. A field
      // none of them tells about is not known, and the state is then approximate.
      let document: Doc | null = after.document;
      const unknown = [...(after.unknown ?? [])];
      for (const path of [...step.updated, ...step.removed]) {
        const recalled = recall(earlier, path);
        if (!recalled) unknown.push(path);
        document = document && withValue(document, path, recalled?.value);
      }
      const exact = after.exact && unknown.length === 0;
      return document ? { document, exact, ...(unknown.length > 0 ? { unknown } : {}) } : undefined;
    }
  }
}

// The state after an event, from the state before it; undefined when the event doesn't say what it left.
function after(step: Step, before: State): State | undefined {
  switch (step.kind) {
    case "field": {
      if (before.document === null) return undefined;
      const document = withValue(before.document, step.path, step.after);
      return document ? { document, exact: before.exact, ...stillUnknown(before, step.path) } : undefined;
    }
    case "rename": {
      if (before.document === null) return undefined;
      const moved = withValue(before.document, step.from, undefined);
      const document = moved && withValue(moved, step.to, step.value);
      return document ? { document, exact: before.exact, ...stillUnknown(before, step.to) } : undefined;
    }
    case "whole":
      return step.after === undefined ? undefined : { document: step.after, exact: true };
    case "seen":
      return { document: step.after, exact: true };
  }
}

// The document's past, from its events and how it is now (null when it doesn't exist any more).
export function rebuild(events: TimelineEvent[], now: Doc | null): Timeline {
  const count = events.length;
  const states: (State | undefined)[] = Array.from({ length: count + 1 }, () => undefined);
  states[count] = { document: now, exact: true };

  // What the events themselves recorded of the whole document.
  events.forEach((event, index) => {
    const recordedAfter = after(event.step, { document: null, exact: true });
    if (index + 1 < count && (event.step.kind === "whole" || event.step.kind === "seen") && recordedAfter) {
      states[index + 1] ??= recordedAfter;
    }
    if (event.step.kind === "whole" && event.step.before !== undefined) {
      states[index] ??= { document: event.step.before, exact: true };
    }
  });

  // Back from what is known through the changes that say what they replaced, then forward through those that
  // say what they left; twice, so that each can start from what the other found.
  for (let round = 0; round < 2; round++) {
    for (let index = count; index > 0; index--) {
      const known = states[index];
      if (known && !states[index - 1]) {
        states[index - 1] = before(events[index - 1].step, known, events.slice(0, index - 1));
      }
    }
    for (let index = 1; index <= count; index++) {
      const known = states[index - 1];
      if (known && !states[index]) states[index] = after(events[index - 1].step, known);
    }
  }

  // Where the state after an event isn't what the event left, something else changed it in between.
  const gaps = events.map((event, index) => {
    const state = states[index + 1];
    return state !== undefined && !agrees(event.step, state.document);
  });

  return { events, states, gaps };
}

// The document to write to put a moment back: as it was then, except for the fields whose value then isn't
// known, which keep the value they have now rather than being lost.
export function restorable(state: State, now: Doc | null): Doc | null {
  if (state.document === null || now === null) return state.document;
  let document: Doc | null = state.document;
  for (const path of state.unknown ?? []) {
    document = document && withValue(document, path, valueAt(now, path));
  }
  return document;
}

const typed = (value: Doc) => Object.keys(value).some((key) => key.startsWith("$"));

// The fields that differ between two versions of a document, top-level ones and nested ones by their path.
export function changedPaths(a: Doc | null, b: Doc | null, prefix = ""): string[] {
  if (a === null || b === null) return a === b ? [] : [prefix || "(whole document)"];
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  return keys.flatMap((key) => {
    const path = prefix ? `${prefix}.${key}` : key;
    const [x, y] = [a[key], b[key]];
    if (x === undefined || y === undefined) return x === y ? [] : [path];
    // A typed value such as { $numberInt: "20" } is one value, not fields to look into.
    if (isDoc(x) && isDoc(y) && !typed(x) && !typed(y)) return changedPaths(x, y, path);
    return sameValue(x, y) ? [] : [path];
  });
}
