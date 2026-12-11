import type { TypeCount } from "../../services/mongoApiService";

// Readable names for the types as $type reports them.
const TYPE_LABEL: Record<string, string> = {
  double: "Double",
  string: "String",
  object: "Object",
  array: "Array",
  binData: "Binary",
  undefined: "Undefined",
  objectId: "ObjectId",
  bool: "Boolean",
  date: "Date",
  null: "Null",
  regex: "Regular expression",
  javascript: "JavaScript",
  javascriptWithScope: "JavaScript",
  symbol: "Symbol",
  int: "Int32",
  timestamp: "Timestamp",
  long: "Int64",
  decimal: "Decimal128",
  minKey: "MinKey",
  maxKey: "MaxKey",
  missing: "Missing",
};

export const typeLabel = (typeName: string) => TYPE_LABEL[typeName] ?? typeName;

const NUMBERS = ["int", "long", "double", "decimal"];

// Types whose smallest and largest values say something about the field.
export const hasRange = (typeName: string) => NUMBERS.includes(typeName) || typeName === "date";

// Where the field is absent or empty: not a type of value it holds.
export const isAbsence = (typeName: string) => typeName === "missing" || typeName === "null";

// The types the field actually holds values of, when there are more than one.
export function mixedTypes(types: Pick<TypeCount, "typeName">[]): string[] {
  const held = types.filter((entry) => !isAbsence(entry.typeName)).map((entry) => entry.typeName);
  return held.length > 1 ? held : [];
}

// Whether all the mixed types are numbers, which compare with each other in filters and sorts.
export const onlyNumbers = (typeNames: string[]) => typeNames.every((name) => NUMBERS.includes(name));

// A share as a short percentage: "<1%" for a few, never "100%" while some are left out.
export function share(count: number, total: number): string {
  if (total <= 0 || count <= 0) return "0%";

  const percent = (count / total) * 100;
  if (percent < 1) return "<1%";
  if (percent > 99 && count < total) return ">99%";
  return `${Math.round(percent)}%`;
}
