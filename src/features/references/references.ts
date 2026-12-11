import { classify } from "../../lib/ejson";
import type { EJson } from "../../services/mongoApiService";
import type { FilterState } from "../documents/savedFilters";

// Names such as customerId, customer_id, productRef, owner.id: fields that usually hold another document's _id.
const REFERENCE_NAME = /(Id|_id|Ref|_ref)$|^(id|ref)$/;
const ID_TYPES = new Set(["ObjectId", "String", "Int32", "Int64", "Number", "UUID"]);

// Whether a value is worth following to the document it points to: an ObjectId anywhere but a document's
// own _id, or an id-like value in a field named like a reference.
export function canFollow(value: EJson, location: string): boolean {
  if (location === "_id") return false;

  const classified = classify(value);
  if (classified.kind !== "scalar") return false;
  if (classified.type === "ObjectId") return true;

  const name = location.split(".").filter((part) => !/^\d+$/.test(part)).pop() ?? "";
  return ID_TYPES.has(classified.type) && REFERENCE_NAME.test(name);
}

// The filter that shows the documents whose `field` is `value`.
export const filterOn = (field: string, value: EJson): FilterState => ({
  conditions: [{ field, operator: "eq", value }],
  match: "all",
  sort: null,
});
