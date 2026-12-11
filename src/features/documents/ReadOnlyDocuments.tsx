import { Braces, Copy } from "lucide-react";
import { useMemo, useState } from "react";
import { MenuItem } from "../../components/ui/menu-item";
import { Popover, PopoverAnchor, PopoverContent } from "../../components/ui/popover";
import { formatShell } from "../../lib/shellSyntax";
import type { EJson } from "../../services/mongoApiService";
import { EMPTY_LAYOUT, type ColumnLayout } from "./columns";
import { DocumentActionsContext, type DocumentActions } from "./documentActions";
import { DocumentList } from "./DocumentList";
import { DocumentTable } from "./DocumentTable";
import type { Sort } from "./filter";
import { sortDocuments } from "./readOnlySort";

type Document = { [key: string]: EJson };

const copy = (text: string) => void navigator.clipboard.writeText(text).catch(() => undefined);

// What a menu here copies, and the element it opens at.
interface CopyTarget {
  element: HTMLElement;
  value: EJson;
  what: string;
}

// Documents that can't be changed here, such as the results of a pipeline, shown as the Documents section shows
// them: in a list or a table, with the same colours, objects and arrays to open, columns to arrange, and sorting
// by a column among the documents already read. Their menus copy.
export function ReadOnlyDocuments({ documents, view }: { documents: Document[]; view: "list" | "table" }) {
  const [sort, setSort] = useState<Sort | null>(null);
  const [layout, setLayout] = useState<ColumnLayout>(EMPTY_LAYOUT);
  const [menu, setMenu] = useState<CopyTarget | null>(null);
  const shown = useMemo(() => sortDocuments(documents, sort), [documents, sort]);

  const actions = useMemo<DocumentActions>(
    () => ({
      readOnly: true,
      sort,
      onToggleSort: (field) =>
        setSort((current) =>
          current?.field !== field
            ? { field, direction: 1 }
            : current.direction === 1
              ? { field, direction: -1 }
              : null,
        ),
      onValueClick: (target) => setMenu({ element: target.element, value: target.value, what: target.location }),
      onValueEdit: () => {},
      onAddInside: () => {},
      canAddInside: () => false,
      onRename: () => {},
      canRename: () => false,
      editingKey: null,
      renderEditor: () => null,
      onEditDocument: () => {},
      canModify: () => false,
      onDocumentMenu: (target) =>
        setMenu({ element: target.element, value: shown[target.documentIndex] ?? null, what: "document" }),
      onFollow: () => {},
      onDistribution: () => {},
      isMarked: () => false,
      onUnmark: () => {},
    }),
    [sort, shown],
  );

  return (
    <DocumentActionsContext.Provider value={actions}>
      {view === "table" ? (
        <DocumentTable documents={shown} fields={[]} layout={layout} onLayoutChange={setLayout} wrap={false} />
      ) : (
        <DocumentList documents={shown} />
      )}
      {menu && (
        <Popover open onOpenChange={(open) => !open && setMenu(null)}>
          <PopoverAnchor virtualRef={{ current: menu.element }} />
          <PopoverContent role="menu" className="w-56 p-1">
            <p className="truncate px-2 py-1 font-mono text-xs text-subtle">{menu.what}</p>
            <MenuItem
              icon={<Copy />}
              onSelect={() => {
                copy(JSON.stringify(menu.value, null, 2));
                setMenu(null);
              }}
            >
              Copy as Extended JSON
            </MenuItem>
            <MenuItem
              icon={<Braces />}
              onSelect={() => {
                copy(formatShell(menu.value));
                setMenu(null);
              }}
            >
              Copy as in the shell
            </MenuItem>
          </PopoverContent>
        </Popover>
      )}
    </DocumentActionsContext.Provider>
  );
}
