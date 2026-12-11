import { classify } from "../../lib/ejson";
import { readStored, writeStored } from "../../lib/storage";
import type { EJson } from "../../services/mongoApiService";
import type { FieldInfo } from "./filter";

// How the table of one collection is laid out. Columns not mentioned anywhere are the top-level fields
// of the page, shown after the ordered ones in the order they first appear.
export interface ColumnLayout {
  // Columns in the order the user put them, nested fields included.
  order: string[];
  hidden: string[];
  // Columns kept on the left while scrolling sideways.
  pinned: string[];
  // Widths in pixels of the columns the user resized.
  widths: { [column: string]: number };
}

export const EMPTY_LAYOUT: ColumnLayout = { order: [], hidden: [], pinned: [], widths: {} };

export const MIN_WIDTH = 48;
export const MAX_WIDTH = 1200;

type Document = { [key: string]: EJson };

// Top-level fields of the documents, in the order they first appear.
export function topLevelFields(documents: Document[]): string[] {
  const seen = new Set<string>();

  for (const document of documents) {
    for (const key of Object.keys(document)) {
      seen.add(key);
    }
  }

  return [...seen];
}

// Top-level fields known for the collection, then any new ones of the page. Taken from the collection
// rather than the page alone, so that sorting or paging to documents without a field keeps its column.
export function tableFields(fields: FieldInfo[], documents: Document[]): string[] {
  const known = fields.map((field) => field.path).filter((path) => !path.includes("."));
  return [...new Set([...known, ...topLevelFields(documents)])];
}

// Fields that can be a column: every field not reached through an array, as one cell holds one value.
export function columnFields(fields: FieldInfo[]): string[] {
  const arrays = new Set(fields.filter((field) => field.types.includes("Array")).map((field) => field.path));

  return fields
    .map((field) => field.path)
    .filter((path) => {
      const parts = path.split(".");
      return parts.every((_, index) => index === parts.length - 1 || !arrays.has(parts.slice(0, index + 1).join(".")));
    });
}

// The columns to show, pinned ones first.
export function visibleColumns(layout: ColumnLayout, topLevel: string[]): string[] {
  const hidden = new Set(layout.hidden);
  const ordered = new Set(layout.order);
  const columns = [...layout.order, ...topLevel.filter((field) => !ordered.has(field))].filter(
    (column) => !hidden.has(column),
  );
  const pinned = layout.pinned.filter((column) => columns.includes(column));

  return [...pinned, ...columns.filter((column) => !pinned.includes(column))];
}

// The value at a dotted path through objects, or undefined when the document has none.
export function valueAt(document: Document, path: string): EJson | undefined {
  let value: EJson | undefined = document;

  for (const key of path.split(".")) {
    if (value === undefined) return undefined;
    const classified = classify(value);
    if (classified.kind !== "object") return undefined;
    value = (value as Document)[key];
  }

  return value;
}

const without = (list: string[], column: string) => list.filter((item) => item !== column);

// Moves `column` to the place of `before` among the visible columns, or to the end when it is null.
export function moveColumn(layout: ColumnLayout, visible: string[], column: string, before: string | null): ColumnLayout {
  const rest = without(visible, column);
  const index = before === null ? rest.length : rest.indexOf(before);
  if (index < 0) return layout;

  const order = [...rest.slice(0, index), column, ...rest.slice(index)];
  // Columns the user hid keep their place for when they come back.
  const kept = layout.order.filter((item) => !order.includes(item));

  return { ...layout, order: [...order, ...kept] };
}

export function hideColumn(layout: ColumnLayout, column: string): ColumnLayout {
  return {
    ...layout,
    hidden: [...without(layout.hidden, column), column],
    pinned: without(layout.pinned, column),
  };
}

// Shows a hidden column where it was, or a new one after the visible columns.
export function showColumn(layout: ColumnLayout, visible: string[], column: string): ColumnLayout {
  const hidden = without(layout.hidden, column);
  // A hidden column that was never ordered is a top-level field, which comes back in its own place.
  if (layout.order.includes(column) || layout.hidden.includes(column)) return { ...layout, hidden };

  const kept = layout.order.filter((item) => !visible.includes(item));
  return { ...layout, hidden, order: [...visible, column, ...kept] };
}

export function setPinned(layout: ColumnLayout, column: string, pinned: boolean): ColumnLayout {
  return { ...layout, pinned: pinned ? [...without(layout.pinned, column), column] : without(layout.pinned, column) };
}

export function setWidth(layout: ColumnLayout, column: string, width: number | null): ColumnLayout {
  const widths = { ...layout.widths };

  if (width === null) {
    delete widths[column];
  } else {
    widths[column] = Math.round(Math.min(Math.max(width, MIN_WIDTH), MAX_WIDTH));
  }

  return { ...layout, widths };
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const storageKey = (connectionId: string, database: string, collection: string) =>
  `taliaturi.columns:${JSON.stringify([connectionId, database, collection])}`;

// Reads a stored layout, tolerating anything a previous version or a hand edit may have left.
export function parseLayout(text: string | null): ColumnLayout {
  if (!text) return EMPTY_LAYOUT;

  try {
    const stored: unknown = JSON.parse(text);
    if (typeof stored !== "object" || stored === null) return EMPTY_LAYOUT;
    const { order, hidden, pinned, widths } = stored as { [key: string]: unknown };
    const validWidths: ColumnLayout["widths"] = {};

    if (typeof widths === "object" && widths !== null) {
      for (const [column, width] of Object.entries(widths)) {
        if (typeof width === "number" && Number.isFinite(width)) validWidths[column] = width;
      }
    }

    return { order: strings(order), hidden: strings(hidden), pinned: strings(pinned), widths: validWidths };
  } catch {
    return EMPTY_LAYOUT;
  }
}

export const isEmptyLayout = (layout: ColumnLayout) =>
  !layout.order.length && !layout.hidden.length && !layout.pinned.length && !Object.keys(layout.widths).length;

export function loadLayout(connectionId: string, database: string, collection: string): ColumnLayout {
  return parseLayout(readStored(storageKey(connectionId, database, collection)));
}

export function saveLayout(connectionId: string, database: string, collection: string, layout: ColumnLayout): void {
  writeStored(storageKey(connectionId, database, collection), JSON.stringify(layout));
}
