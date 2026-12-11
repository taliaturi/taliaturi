import { classify } from "../../lib/ejson";
import { LOCALE } from "../../lib/format";
import type { EJson } from "../../services/mongoApiService";
import { valueAt } from "./columns";
import type { Sort } from "./filter";

type Document = { [key: string]: EJson };

// Where a value goes when sorting results already read: as MongoDB orders types, missing and null first, then
// numbers, strings, objects, arrays, and the others; within a type, by value.
function rank(value: EJson | undefined): [number, number | string] {
  if (value === undefined || value === null) return [0, 0];
  const classified = classify(value);
  if (classified.kind === "object") return [4, JSON.stringify(value)];
  if (classified.kind === "array") return [5, JSON.stringify(value)];
  switch (classified.type) {
    case "Int32":
    case "Int64":
    case "Double":
    case "Decimal128":
    case "Number":
      return [1, Number(classified.text)];
    case "String":
      return [2, classified.text];
    case "Boolean":
      return [6, classified.text === "true" ? 1 : 0];
    case "Date":
      return [7, Date.parse(classified.text)];
    default:
      return [8, classified.text];
  }
}

function compare(a: EJson | undefined, b: EJson | undefined): number {
  const [typeA, valueA] = rank(a);
  const [typeB, valueB] = rank(b);
  if (typeA !== typeB) return typeA - typeB;
  if (typeof valueA === "number" && typeof valueB === "number") return valueA - valueB;
  return String(valueA).localeCompare(String(valueB), LOCALE);
}

// The documents sorted by a field, keeping their order where the field ties; as they are without a sort.
export function sortDocuments(documents: Document[], sort: Sort | null): Document[] {
  if (!sort) return documents;
  return documents
    .map((document, index) => ({ document, index }))
    .sort(
      (a, b) =>
        compare(valueAt(a.document, sort.field), valueAt(b.document, sort.field)) * sort.direction || a.index - b.index,
    )
    .map(({ document }) => document);
}
