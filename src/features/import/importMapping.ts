import type { FieldKind, FieldMapping, FileInfo, ImportMode } from "../../services/mongoApiService";

export const KIND_LABEL: Record<FieldKind, string> = {
  keep: "As in the file",
  auto: "Number or text",
  string: "Text",
  number: "Number",
  boolean: "True or false",
  date: "Date",
  objectId: "ObjectId",
};

export const MODE_LABEL: Record<ImportMode, { title: string; detail: string }> = {
  insert: { title: "Add as new documents", detail: "A record whose _id is already taken is left out." },
  merge: {
    title: "Update matching documents, add the others",
    detail: "A matching document gets the record's fields and keeps the rest.",
  },
  replace: {
    title: "Replace matching documents, add the others",
    detail: "A matching document becomes the record, losing fields the file doesn't have.",
  },
  update: { title: "Only update matching documents", detail: "Records that match nothing are left out." },
};

// Every field of the file kept under its own name: CSV text read as numbers where it is one.
export function initialMapping(info: FileInfo): FieldMapping[] {
  return info.fields.map((field) => ({
    source: field.name,
    target: field.name,
    include: true,
    kind: info.format === "csv" ? "auto" : "keep",
  }));
}

const targetOf = (field: FieldMapping) => field.target.trim() || field.source;

// What stops the mapping from making valid documents, or null.
export function mappingProblem(mapping: FieldMapping[]): string | null {
  const targets = mapping.filter((field) => field.include).map(targetOf);

  if (targets.length === 0) return "Choose at least one field to import";

  const invalid = targets.find((target) => target.startsWith("$") || target.split(".").some((part) => part === ""));
  if (invalid) return `"${invalid}" can't be a field name`;

  const repeated = targets.find((target, index) => targets.indexOf(target) !== index);
  if (repeated) return `Two fields go to ${repeated}`;

  const nested = targets.find((target) => targets.some((other) => other.startsWith(`${target}.`)));
  if (nested) return `${nested} can't hold a value and fields at once`;

  return null;
}

// The field names documents will have, for choosing the fields that match them.
export const targetNames = (mapping: FieldMapping[]) => mapping.filter((field) => field.include).map(targetOf);
