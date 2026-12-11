import { createContext, useContext, type ReactNode } from "react";
import type { EJson } from "../../services/mongoApiService";
import type { DocumentTarget } from "./DocumentMenu";
import type { Sort } from "./filter";

// A value the user pointed at in the list or the table.
export interface ValueTarget {
  // Element to anchor menus and editors to.
  element: HTMLElement;
  value: EJson;
  // Position of its document in the current page.
  documentIndex: number;
  // Path used in queries: dotted, without array indexes.
  field: string;
  // Exact location inside the document, array indexes included, e.g. "items.0.qty".
  location: string;
  // True when the value is itself an element of an array, where it can't simply be removed.
  arrayElement: boolean;
}

export interface DocumentActions {
  // Documents that can't be changed here, such as a pipeline's results: no hint of editing is given.
  readOnly?: boolean;
  sort: Sort | null;
  // Cycles a field through ascending, descending and unsorted.
  onToggleSort: (field: string) => void;
  // Opens the value menu.
  onValueClick: (target: ValueTarget) => void;
  // Starts editing the value directly.
  onValueEdit: (target: ValueTarget) => void;
  // Opens an object or an array with a new empty row, to add a field or an item to it.
  onAddInside: (target: ValueTarget) => void;
  // Whether a field or an item can be added to the object or array at a target.
  canAddInside: (target: ValueTarget) => boolean;
  // Renames the field at a target, where it can be.
  onRename: (target: ValueTarget) => void;
  canRename: (target: ValueTarget) => boolean;
  // The document being edited in place (its `documentKey`), and the editor that takes its place.
  editingKey: string | null;
  renderEditor: (documentIndex: number) => ReactNode;
  // Starts editing a document in place, where documents can be changed.
  onEditDocument: (documentIndex: number) => void;
  canModify: (documentIndex: number) => boolean;
  // Opens the menu with the actions on a whole document.
  onDocumentMenu: (target: DocumentTarget) => void;
  // Opens the document a value refers to.
  onFollow: (target: ValueTarget) => void;
  // Shows how a field's values are spread over the documents of the filter.
  onDistribution: (field: string) => void;
  // Whether a document is the one marked for comparison.
  isMarked: (document: { [key: string]: EJson }) => boolean;
  onUnmark: () => void;
}

export const DocumentActionsContext = createContext<DocumentActions | null>(null);

export function useDocumentActions(): DocumentActions {
  const actions = useContext(DocumentActionsContext);

  if (!actions) {
    throw new Error("Document views must be rendered inside DocumentsView");
  }

  return actions;
}

// Stable React key: rows keep their expanded state when documents are inserted or removed around them.
export function documentKey(document: { [key: string]: EJson }, index: number): string {
  return document._id === undefined ? `index:${index}` : `id:${JSON.stringify(document._id)}`;
}
