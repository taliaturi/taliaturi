import type { CollectionDiff, EJson, SchemaChange } from "../../services/mongoApiService";

// A change the user can choose to apply, with whether it is chosen at first.
export interface ChangeOption {
  id: string;
  change: SchemaChange;
  label: string;
  // Chosen at first: what only adds to the target. Replacing or dropping is left to the user.
  chosen: boolean;
  // Removes or rebuilds something in the target.
  destructive: boolean;
}

const isObject = (value: EJson): value is { [key: string]: EJson } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A key direction or kind as MongoDB writes it: 1, -1, "text"…
function keyValue(value: EJson): string {
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return `"${value}"`;
  if (isObject(value)) {
    const number = value.$numberInt ?? value.$numberLong ?? value.$numberDouble;
    if (typeof number === "string") return String(Number(number));
  }
  return JSON.stringify(value);
}

// "{ email: 1 } unique, sparse" from a createIndexes specification.
export function describeIndex(spec: EJson): string {
  if (!isObject(spec)) return "";

  const keys = isObject(spec.key)
    ? `{ ${Object.entries(spec.key)
        .map(([field, value]) => `${field}: ${keyValue(value)}`)
        .join(", ")} }`
    : "";
  const flags = [
    spec.unique === true && "unique",
    spec.sparse === true && "sparse",
    spec.partialFilterExpression !== undefined && "partial",
    spec.expireAfterSeconds !== undefined && "expiring",
    spec.hidden === true && "hidden",
    spec.collation !== undefined && "with collation",
  ].filter(Boolean);

  return [keys, flags.join(", ")].filter(Boolean).join(" ");
}

// Whether a collection differs at all between the two sides.
export const differs = (diff: CollectionDiff) =>
  diff.presence !== "both" ||
  diff.sourceType !== diff.targetType ||
  diff.options.length > 0 ||
  diff.indexes.some((index) => index.status !== "same" && index.status !== "renamed");

export function changeOptions(diffs: CollectionDiff[]): ChangeOption[] {
  const options: ChangeOption[] = [];
  const add = (change: SchemaChange, label: string, chosen: boolean, destructive = false) =>
    options.push({ id: JSON.stringify(change), change, label, chosen, destructive });

  for (const diff of diffs) {
    const collection = diff.name;

    if (diff.presence === "sourceOnly") {
      const indexes = diff.indexes.length;
      add(
        { kind: "createCollection", collection },
        `Create the ${diff.sourceType === "view" ? "view" : "collection"} ${collection}${
          indexes > 0 ? ` with its ${indexes === 1 ? "index" : `${indexes} indexes`}` : ""
        }`,
        true,
      );
      continue;
    }

    if (diff.presence !== "both" || diff.sourceType !== diff.targetType) continue;

    const keys = diff.options.filter((option) => option.changeable).map((option) => option.key);
    if (keys.length > 0) {
      add({ kind: "updateOptions", collection, keys }, `Change ${keys.join(", ")} of ${collection}`, true);
    }

    for (const index of diff.indexes) {
      if (index.status === "missing") {
        add(
          { kind: "createIndex", collection, index: index.name },
          `Create the index ${index.name} on ${collection}`,
          true,
        );
      } else if (index.status === "different") {
        add(
          { kind: "replaceIndex", collection, index: index.name },
          `Rebuild the index ${index.name} on ${collection} as in the reference`,
          false,
          true,
        );
      } else if (index.status === "extra") {
        add(
          { kind: "dropIndex", collection, index: index.name },
          `Drop the index ${index.name} from ${collection}`,
          false,
          true,
        );
      }
    }
  }

  return options;
}

export interface DiffSummary {
  onlySource: number;
  onlyTarget: number;
  different: number;
  same: number;
}

export function summarize(diffs: CollectionDiff[]): DiffSummary {
  return {
    onlySource: diffs.filter((diff) => diff.presence === "sourceOnly").length,
    onlyTarget: diffs.filter((diff) => diff.presence === "targetOnly").length,
    different: diffs.filter((diff) => diff.presence === "both" && differs(diff)).length,
    same: diffs.filter((diff) => !differs(diff)).length,
  };
}

// An option's value in one line, or "not set".
export function optionText(value: EJson): string {
  if (value === null) return "not set";
  return typeof value === "string" ? value : JSON.stringify(value);
}
