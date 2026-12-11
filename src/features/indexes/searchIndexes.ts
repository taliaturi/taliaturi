// Atlas Search and Vector Search indexes: the definitions offered to start from, and their status in words.

export type SearchKind = "search" | "vectorSearch";

export const TEMPLATES: Record<SearchKind, { label: string; definition: string; description: string }> = {
  search: {
    label: "Atlas Search",
    description: "Full-text search with $search; dynamic mapping indexes every field.",
    definition: "{\n  mappings: { dynamic: true }\n}",
  },
  vectorSearch: {
    label: "Vector Search",
    description:
      "Similarity search on embeddings with $vectorSearch: set the field, its dimensions and the similarity.",
    definition:
      '{\n  fields: [\n    { type: "vector", path: "embedding", numDimensions: 1536, similarity: "cosine" }\n  ]\n}',
  },
};

export interface StatusText {
  text: string;
  tone: "ready" | "working" | "failed";
}

export function describeStatus(status: string | null, queryable: boolean): StatusText {
  switch (status) {
    case "READY":
      return { text: "Ready", tone: "ready" };
    case "BUILDING":
    case "PENDING":
      return { text: queryable ? "Rebuilding, still answering" : "Building", tone: "working" };
    case "DELETING":
      return { text: "Being deleted", tone: "working" };
    case "STALE":
      return { text: "Out of date, still answering", tone: "working" };
    case "FAILED":
      return { text: "Failed", tone: "failed" };
    default:
      return { text: status ?? (queryable ? "Ready" : "Unknown"), tone: queryable ? "ready" : "working" };
  }
}

// What stops a new index from being created, or null.
export function newIndexProblem(name: string, existing: string[]): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a name for the index";
  if (existing.includes(trimmed)) return `An index named ${trimmed} already exists`;
  return null;
}
