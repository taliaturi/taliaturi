import { createContext, useContext } from "react";
import type { EJson } from "../../services/mongoApiService";

// One side of a comparison: a document, found again by its _id when the comparison opens.
export interface CompareSide {
  connectionId: string;
  database: string;
  collection: string;
  id: EJson;
  // The document as it was last read, shown when it can't be read again.
  snapshot?: { [key: string]: EJson };
}

export interface Compare {
  // The document marked to be compared with another, kept across tabs and connections.
  marked: CompareSide | null;
  mark: (side: CompareSide | null) => void;
}

export const CompareContext = createContext<Compare | null>(null);

// Absent outside the app shell, e.g. in a view rendered on its own: comparing is then not offered.
export const useCompare = () => useContext(CompareContext);

export const sameSide = (a: CompareSide, b: CompareSide) =>
  a.connectionId === b.connectionId &&
  a.database === b.database &&
  a.collection === b.collection &&
  JSON.stringify(a.id) === JSON.stringify(b.id);
