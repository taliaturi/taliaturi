import type { FieldSchema } from "../../services/mongoApiService";
import { mixedTypes, onlyNumbers, typeLabel } from "../distribution/distribution";
import { LOCALE } from "../../lib/format";

const isInside = (path: string, parent: string) => path.startsWith(`${parent}.`);

export const hasChildren = (fields: FieldSchema[], path: string) => fields.some((field) => isInside(field.path, path));

// The fields to show: those not inside a collapsed one.
export function visibleFields(fields: FieldSchema[], collapsed: Set<string>): FieldSchema[] {
  return fields.filter((field) => ![...collapsed].some((parent) => isInside(field.path, parent)));
}

// The last part of a dotted path, as the tree shows it under its parent.
export const leafName = (path: string) => path.slice(path.lastIndexOf(".") + 1);

export interface FieldNote {
  text: string;
  warning: boolean;
}

// What is worth knowing about a field, besides its types.
export function fieldNotes(field: FieldSchema, total: number): FieldNote[] {
  const notes: FieldNote[] = [];
  const typeNames = field.types.map(([name]) => ({ typeName: name }));
  const mixed = mixedTypes(typeNames);

  if (mixed.length > 0 && !onlyNumbers(mixed)) {
    notes.push({ text: `Mixed types: ${mixed.map(typeLabel).join(", ")}`, warning: true });
  }

  const missing = total - field.documents;
  if (missing > 0 && field.depth === 0) {
    notes.push({
      text: `Missing in ${missing.toLocaleString(LOCALE)} of ${total.toLocaleString(LOCALE)} documents`,
      warning: false,
    });
  }

  if (field.shortest !== null && field.longest !== null && field.averageLength !== null) {
    const average = Math.round(field.averageLength * 10) / 10;
    notes.push({
      text:
        field.shortest === field.longest
          ? `Arrays of ${field.shortest} element${field.shortest === 1 ? "" : "s"}`
          : `Arrays of ${field.shortest} to ${field.longest} elements, ${average} on average`,
      warning: false,
    });
  }

  return notes;
}

// The share of documents that have a field, as a percentage that never rounds a part up to all.
export function presence(documents: number, total: number): string {
  if (total === 0) return "0%";
  if (documents === total) return "100%";
  const percent = (documents / total) * 100;
  if (percent < 1) return "<1%";
  return `${Math.min(Math.round(percent), 99)}%`;
}
