import { Braces, Columns2, Copy, CopyPlus, FileOutput, GitCompareArrows, History, Link, Pencil, Plus, Trash2 } from "lucide-react";
import { MenuItem } from "../../components/ui/menu-item";
import { Popover, PopoverAnchor, PopoverContent } from "../../components/ui/popover";

export interface DocumentTarget {
  // Element to anchor the menu to.
  element: HTMLElement;
  // Position of the document in the current page.
  documentIndex: number;
}

interface DocumentMenuProps {
  target: DocumentTarget;
  // False for documents that can't be changed (views, documents without an _id).
  canModify: boolean;
  onClose: () => void;
  // Edits the fields in place; `onEdit` edits the whole document as JSON.
  onEditInPlace: () => void;
  onEdit: () => void;
  onAddField: () => void;
  onDuplicate: () => void;
  onCopy: () => void;
  onDelete: () => void;
  // Absent for documents without an _id.
  onFindReferrers?: () => void;
  // Absent for documents without an _id.
  onCopyTo?: () => void;
  // Absent for documents without an _id, and in views.
  onHistory?: () => void;
  // Comparing, absent for documents without an _id.
  compare?: {
    // Whether this document is the one marked for comparison.
    isMarked: boolean;
    onToggleMark: () => void;
    // Where the marked document is, when another one is marked.
    markedPlace?: string;
    onCompareWithMarked?: () => void;
    onCompareElsewhere: () => void;
  };
}

export function DocumentMenu({
  target,
  canModify,
  onClose,
  onEditInPlace,
  onEdit,
  onAddField,
  onDuplicate,
  onCopy,
  onDelete,
  onFindReferrers,
  onCopyTo,
  onHistory,
  compare,
}: DocumentMenuProps) {

  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverAnchor virtualRef={{ current: target.element }} />
      <PopoverContent role="menu" className="w-56 p-1">
        {canModify && (
          <>
            <MenuItem icon={<Pencil />} onSelect={run(onEditInPlace)}>
              Edit document
            </MenuItem>
            <MenuItem icon={<Braces />} onSelect={run(onEdit)}>
              Edit as JSON…
            </MenuItem>
            <MenuItem icon={<Plus />} onSelect={run(onAddField)}>
              Add field…
            </MenuItem>
            <MenuItem icon={<CopyPlus />} onSelect={run(onDuplicate)}>
              Duplicate
            </MenuItem>
          </>
        )}
        <MenuItem icon={<Copy />} onSelect={run(onCopy)}>
          Copy as Extended JSON
        </MenuItem>
        {onCopyTo && (
          <MenuItem icon={<FileOutput />} onSelect={run(onCopyTo)}>
            Copy to another collection…
          </MenuItem>
        )}
        {onHistory && (
          <MenuItem icon={<History />} onSelect={run(onHistory)}>
            History of this document…
          </MenuItem>
        )}
        {onFindReferrers && (
          <MenuItem icon={<Link />} onSelect={run(onFindReferrers)}>
            Find documents referring to it
          </MenuItem>
        )}
        {compare && (
          <>
            <div className="my-1 border-t" />
            {compare.onCompareWithMarked && (
              <MenuItem icon={<Columns2 />} onSelect={run(compare.onCompareWithMarked)}>
                Compare with the marked one
                <span className="truncate text-subtle">{compare.markedPlace}</span>
              </MenuItem>
            )}
            <MenuItem icon={<GitCompareArrows />} onSelect={run(compare.onToggleMark)}>
              {compare.isMarked ? "Unmark for comparison" : "Mark for comparison"}
            </MenuItem>
            <MenuItem icon={<Columns2 />} onSelect={run(compare.onCompareElsewhere)}>
              Compare with the same _id elsewhere…
            </MenuItem>
          </>
        )}
        {canModify && (
          <>
            <div className="my-1 border-t" />
            {/* Deleting can be undone, so it doesn't ask first. */}
            <MenuItem icon={<Trash2 />} tone="danger" onSelect={run(onDelete)}>
              Delete document
              <span className="text-subtle">Del</span>
            </MenuItem>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
