import { formatShell, parseShell, ShellSyntaxError } from "../../lib/shellSyntax";
import type { EJson } from "../../services/mongoApiService";

// The stages offered first, each with what it does and a body to start from.
export const STAGES: { operator: string; description: string; template: string }[] = [
  { operator: "$match", description: "Keep the documents that match a filter", template: '{ status: "new" }' },
  { operator: "$project", description: "Choose, rename or compute the fields", template: "{ _id: 0, name: 1 }" },
  {
    operator: "$group",
    description: "Group documents and count or sum per group",
    template: '{ _id: "$status", count: { $sum: 1 } }',
  },
  { operator: "$sort", description: "Order the documents", template: "{ createdAt: -1 }" },
  { operator: "$limit", description: "Keep only the first documents", template: "10" },
  { operator: "$skip", description: "Leave out the first documents", template: "10" },
  { operator: "$unwind", description: "One document per element of an array", template: '"$items"' },
  {
    operator: "$lookup",
    description: "Join documents of another collection",
    template: '{ from: "customers", localField: "customerId", foreignField: "_id", as: "customer" }',
  },
  { operator: "$addFields", description: "Add or replace fields", template: '{ total: { $sum: "$items.price" } }' },
  { operator: "$set", description: "Add or replace fields (same as $addFields)", template: '{ status: "archived" }' },
  { operator: "$unset", description: "Remove fields", template: '"internalNotes"' },
  { operator: "$count", description: "Count the documents into one field", template: '"total"' },
  { operator: "$sortByCount", description: "Count the documents per value, most first", template: '"$status"' },
  {
    operator: "$facet",
    description: "Run several pipelines on the same documents",
    template: '{ byStatus: [{ $sortByCount: "$status" }] }',
  },
  {
    operator: "$bucket",
    description: "Group documents into ranges",
    template: '{ groupBy: "$total", boundaries: [0, 100, 1000], default: "more" }',
  },
  { operator: "$replaceRoot", description: "Make a sub-document the document", template: '{ newRoot: "$address" }' },
  { operator: "$sample", description: "Pick documents at random", template: "{ size: 10 }" },
  { operator: "$unionWith", description: "Add the documents of another collection", template: '{ coll: "archive" }' },
  {
    operator: "$graphLookup",
    description: "Follow references recursively",
    template:
      '{ from: "employees", startWith: "$managerId", connectFromField: "managerId", connectToField: "_id", as: "chain" }',
  },
  {
    operator: "$setWindowFields",
    description: "Compute over a window of documents, such as a running total",
    template:
      '{ sortBy: { date: 1 }, output: { runningTotal: { $sum: "$amount", window: { documents: ["unbounded", "current"] } } } }',
  },
  {
    operator: "$search",
    description: "Full-text search with an Atlas Search index (first stage)",
    template: '{ index: "default", text: { query: "coffee", path: { wildcard: "*" } } }',
  },
  {
    operator: "$searchMeta",
    description: "Counts and facets of an Atlas Search query (first stage)",
    template: '{ index: "default", count: { type: "total" }, text: { query: "coffee", path: "title" } }',
  },
  {
    operator: "$vectorSearch",
    description: "Documents nearest to a vector, with an Atlas Vector Search index (first stage)",
    template: '{ index: "vectors", path: "embedding", queryVector: [0.1, 0.2, 0.3], numCandidates: 100, limit: 10 }',
  },
  { operator: "$out", description: "Write the results to a collection, replacing it", template: '"report"' },
  {
    operator: "$merge",
    description: "Write the results into a collection, merging them",
    template: '{ into: "report" }',
  },
];

export const isWriting = (operator: string) => operator === "$out" || operator === "$merge";

export const describeStage = (operator: string) =>
  STAGES.find((stage) => stage.operator === operator)?.description ?? "";

export interface StageDraft {
  id: string;
  operator: string;
  // What follows the operator, in shell syntax.
  body: string;
  enabled: boolean;
}

export const newStage = (operator = "$match"): StageDraft => ({
  id: crypto.randomUUID(),
  operator,
  body: STAGES.find((stage) => stage.operator === operator)?.template ?? "{}",
  enabled: true,
});

export type StageValue = { ok: true; stage: EJson } | { ok: false; error: string };

export function stageValue(draft: StageDraft): StageValue {
  if (!/^\$[A-Za-z]+$/.test(draft.operator)) return { ok: false, error: "Choose a stage, such as $match" };

  try {
    return { ok: true, stage: { [draft.operator]: parseShell(draft.body) } };
  } catch (error) {
    return { ok: false, error: error instanceof ShellSyntaxError ? error.message : String(error) };
  }
}

// The pipeline that produces what a stage shows: the stages turned on, up to it. `error` names
// the first stage up to it that can't be read.
export function pipelineUpTo(
  stages: StageDraft[],
  index: number,
): { stages: EJson[]; error: { index: number; message: string } | null } {
  const result: EJson[] = [];

  for (let position = 0; position <= index && position < stages.length; position += 1) {
    const draft = stages[position];
    if (!draft.enabled) continue;

    const value = stageValue(draft);
    if (!value.ok) return { stages: result, error: { index: position, message: value.error } };
    result.push(value.stage);
  }

  return { stages: result, error: null };
}

// The whole pipeline in shell syntax, with the stages turned off left out.
export function pipelineText(stages: StageDraft[]): string {
  const { stages: values } = pipelineUpTo(stages, stages.length - 1);
  return formatShell(values);
}

// Stages from a pipeline written as text, e.g. pasted from the documentation or from code.
export function stagesFromText(text: string): { ok: true; stages: StageDraft[] } | { ok: false; error: string } {
  let value: EJson;
  try {
    value = parseShell(text);
  } catch (error) {
    return { ok: false, error: error instanceof ShellSyntaxError ? error.message : String(error) };
  }

  const list = Array.isArray(value) ? value : [value];
  const stages: StageDraft[] = [];

  for (const [index, stage] of list.entries()) {
    const keys = typeof stage === "object" && stage !== null && !Array.isArray(stage) ? Object.keys(stage) : [];
    if (keys.length !== 1 || !keys[0].startsWith("$")) {
      return { ok: false, error: `Stage ${index + 1} must have exactly one operator, such as $match` };
    }
    const body = (stage as { [key: string]: EJson })[keys[0]];
    stages.push({ id: crypto.randomUUID(), operator: keys[0], body: formatShell(body), enabled: true });
  }

  return { ok: true, stages };
}

// Pipelines saved for a collection.
export interface SavedPipeline {
  id: string;
  name: string;
  stages: { operator: string; body: string; enabled: boolean }[];
}

export function parseSavedPipelines(value: unknown): SavedPipeline[] {
  const saved =
    typeof value === "object" && value !== null && "saved" in value ? (value as { saved: unknown }).saved : [];
  if (!Array.isArray(saved)) return [];

  return saved.flatMap((entry): SavedPipeline[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const { id, name, stages } = entry as { id?: unknown; name?: unknown; stages?: unknown };
    if (typeof id !== "string" || typeof name !== "string" || !Array.isArray(stages)) return [];

    const valid = stages.every(
      (stage) =>
        typeof stage === "object" &&
        stage !== null &&
        typeof (stage as StageDraft).operator === "string" &&
        typeof (stage as StageDraft).body === "string",
    );
    if (!valid) return [];

    return [
      {
        id,
        name,
        stages: (stages as StageDraft[]).map((stage) => ({
          operator: stage.operator,
          body: stage.body,
          enabled: stage.enabled !== false,
        })),
      },
    ];
  });
}

// Adds a pipeline, replacing one with the same name.
export function savePipeline(saved: SavedPipeline[], name: string, stages: StageDraft[]): SavedPipeline[] {
  const kept = stages.map(({ operator, body, enabled }) => ({ operator, body, enabled }));
  const existing = saved.find((pipeline) => pipeline.name.toLowerCase() === name.toLowerCase());

  return existing
    ? saved.map((pipeline) => (pipeline === existing ? { ...pipeline, name, stages: kept } : pipeline))
    : [...saved, { id: crypto.randomUUID(), name, stages: kept }];
}
