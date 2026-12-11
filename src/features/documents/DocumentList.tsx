import { ArrowUpRight, ChevronRight, Ellipsis, GitCompareArrows, Pencil, Plus } from "lucide-react";
import { createContext, useContext, useState, type MouseEvent } from "react";
import { IconButton } from "../../components/ui/button";
import { cn } from "../../lib/cn";
import { useDensity } from "../../lib/density";
import { displayDate, useDateZone } from "../../lib/dates";
import { classify, summarize, TONE_CLASS, type Classified } from "../../lib/ejson";
import type { EJson } from "../../services/mongoApiService";
import { canFollow } from "../references/references";
import { documentKey, useDocumentActions, type ValueTarget } from "./documentActions";

const MAX_STRING_LENGTH = 2000;
const MAX_CHILDREN = 200;
const INDENT = 16;

// Types whose rendering is unambiguous on its own don't need a label.
const UNLABELED_TYPES = new Set(["String", "Boolean", "Null", "Int32", "Double", "Number"]);

interface ScalarValueProps {
  value: Extract<Classified, { kind: "scalar" }>;
  // Opens the value menu, from the keyboard; receives the element to anchor it.
  onActivate: (element: HTMLElement) => void;
  onEdit: (element: HTMLElement) => void;
  // Present for values that refer to another document.
  onFollow?: (element: HTMLElement) => void;
}

function ScalarValue({ value, onActivate, onEdit, onFollow }: ScalarValueProps) {
  const { readOnly } = useDocumentActions();
  const zone = useDateZone();
  const date = value.type === "Date" ? displayDate(value.text, zone) : null;
  const truncated = value.text.length > MAX_STRING_LENGTH;
  const text = date?.text ?? (truncated ? value.text.slice(0, MAX_STRING_LENGTH) : value.text);

  return (
    <span className="min-w-0 break-all whitespace-pre-wrap">
      <span
        role="button"
        tabIndex={0}
        data-value
        title={`${date ? `${date.hint}. ` : ""}${readOnly ? "Right-click to copy" : "Double-click to edit, right-click for more"}`}
        // A click leaves the text free to select; the actions are a right-click away.
        onDoubleClick={(event) => onEdit(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onActivate(event.currentTarget);
          } else if (event.key === "F2") {
            event.preventDefault();
            onEdit(event.currentTarget);
          }
        }}
        className={cn("cursor-text rounded-sm hover:bg-hover", TONE_CLASS[value.tone])}
      >
        {value.type === "String" ? `"${text}"` : text}
      </span>
      {truncated && <span className="text-subtle"> … +{value.text.length - MAX_STRING_LENGTH} chars</span>}
      {!UNLABELED_TYPES.has(value.type) && <span className="ml-2 text-xs text-subtle">{value.type}</span>}
      {onFollow && (
        <button
          type="button"
          title="Open the document it refers to"
          aria-label="Open the document it refers to"
          onClick={(event) => onFollow(event.currentTarget)}
          className="ml-1 inline-flex size-4 translate-y-0.5 items-center justify-center rounded text-subtle hover:bg-hover hover:text-accent"
        >
          <ArrowUpRight className="size-3.5" />
        </button>
      )}
    </span>
  );
}

interface FieldProps {
  name: string;
  value: EJson;
  depth: number;
  // Query path of this value: dotted, and shared by all the elements of an array.
  path: string;
  // Exact location in the document, array indexes included.
  location: string;
  // True when the value is itself an element of an array.
  arrayElement: boolean;
  documentIndex: number;
}

// The location of a value to show open, with the objects and arrays around it: one clicked in the table.
export const OpenLocationContext = createContext<string | null>(null);

function Field({ name, value, depth, path, location, arrayElement, documentIndex }: FieldProps) {
  const opened = useContext(OpenLocationContext);
  const [open, setOpen] = useState(() => opened !== null && (opened === location || opened.startsWith(`${location}.`)));
  const { onValueClick, onValueEdit, onFollow, onAddInside, canAddInside, onRename, canRename } = useDocumentActions();
  const classified = classify(value);
  const target = (element: HTMLElement): ValueTarget => ({
    element,
    value,
    documentIndex,
    field: path,
    location,
    arrayElement,
  });

  const handleContextMenu = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const anchor = event.currentTarget.querySelector<HTMLElement>("[data-value]") ?? event.currentTarget;
    onValueClick(target(anchor));
  };

  // Double-clicking a field's name renames it, where it can be.
  const renamable = canRename(target(globalThis.document.body));
  const nameLabel = (
    <span
      className={cn("shrink-0 text-muted", renamable && "cursor-text")}
      title={renamable ? "Double-click to rename" : undefined}
      onDoubleClick={
        renamable
          ? (event) => {
              event.stopPropagation();
              onRename(target(event.currentTarget));
            }
          : undefined
      }
    >
      {name}:
    </span>
  );

  if (classified.kind === "scalar") {
    return (
      <div
        className="group/field flex items-start gap-2 rounded py-px hover:bg-hover"
        style={{ paddingLeft: depth * INDENT + INDENT }}
        onContextMenu={handleContextMenu}
      >
        {nameLabel}
        <ScalarValue
          value={classified}
          onActivate={(element) => onValueClick(target(element))}
          onEdit={(element) => onValueEdit(target(element))}
          onFollow={canFollow(value, location) ? (element) => onFollow(target(element)) : undefined}
        />
        <IconButton
          label={`Actions on ${name}`}
          className="-my-0.5 ml-auto size-5 opacity-0 group-hover/field:opacity-100 focus-visible:opacity-100"
          onClick={(event) => onValueClick(target(event.currentTarget))}
        >
          <Ellipsis />
        </IconButton>
      </div>
    );
  }

  const isArray = classified.kind === "array";
  const children: [string, EJson][] = isArray
    ? classified.items.map((item, index) => [String(index), item])
    : classified.entries;

  return (
    <>
      <div className="group/field flex items-center rounded hover:bg-hover" onContextMenu={handleContextMenu}>
        <button
          type="button"
          aria-expanded={open}
          // The second click of a double-click on the name renames it instead of folding again.
          onClick={(event) => event.detail <= 1 && setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-2 py-px text-left"
          style={{ paddingLeft: depth * INDENT }}
        >
          <ChevronRight
            className={cn("-mr-2 size-4 shrink-0 p-0.5 text-subtle transition-transform", open && "rotate-90")}
          />
          {nameLabel}
          <span className="text-subtle">{summarize(classified)}</span>
        </button>
        {canAddInside(target(document.body)) && (
          <IconButton
            label={isArray ? `Add an item to ${name}` : `Add a field to ${name}`}
            className="-my-0.5 size-5 opacity-0 group-hover/field:opacity-100 focus-visible:opacity-100"
            onClick={(event) => onAddInside(target(event.currentTarget))}
          >
            <Plus />
          </IconButton>
        )}
        <IconButton
          label={`Actions on ${name}`}
          className="-my-0.5 size-5 opacity-0 group-hover/field:opacity-100 focus-visible:opacity-100"
          onClick={(event) => onValueClick(target(event.currentTarget))}
        >
          <Ellipsis />
        </IconButton>
      </div>
      {open &&
        children
          .slice(0, MAX_CHILDREN)
          .map(([key, child]) => (
            <Field
              key={key}
              name={key}
              value={child}
              depth={depth + 1}
              path={isArray ? path : `${path}.${key}`}
              location={`${location}.${key}`}
              arrayElement={isArray}
              documentIndex={documentIndex}
            />
          ))}
      {open && children.length > MAX_CHILDREN && (
        <div className="py-px text-subtle" style={{ paddingLeft: (depth + 1) * INDENT + INDENT }}>
          … {children.length - MAX_CHILDREN} more not shown
        </div>
      )}
    </>
  );
}

export function DocumentCard({ document, index }: { document: { [key: string]: EJson }; index: number }) {
  const { onDocumentMenu, isMarked, onUnmark, editingKey, renderEditor, onEditDocument, canModify } =
    useDocumentActions();
  const marked = isMarked(document);
  const compact = useDensity() === "compact";

  if (editingKey === documentKey(document, index)) {
    return (
      <article className="rounded-md border border-accent bg-panel py-2 ring-1 ring-accent/30">
        {renderEditor(index)}
      </article>
    );
  }

  return (
    <article
      data-document-index={index}
      className={cn(
        "group relative rounded-md border bg-panel pr-9 pl-1 font-mono text-xs",
        compact ? "py-1 leading-snug" : "py-2 leading-relaxed",
        marked && "border-accent ring-1 ring-accent/40",
      )}
      onContextMenu={(event) => {
        event.preventDefault();
        const button = event.currentTarget.querySelector<HTMLElement>("[data-document-menu]");
        onDocumentMenu({ element: button ?? event.currentTarget, documentIndex: index });
      }}
    >
      {marked && (
        <p className="mb-1 flex items-center gap-1.5 pl-2 font-sans text-xs text-accent">
          <GitCompareArrows className="size-3.5" />
          Marked for comparison
          <button type="button" onClick={onUnmark} className="rounded px-1 text-muted hover:bg-hover hover:text-fg">
            Unmark
          </button>
        </p>
      )}
      <IconButton
        label="Document actions"
        data-document-menu
        className="absolute top-1.5 right-1.5 opacity-50 group-hover:opacity-100 focus-visible:opacity-100"
        onClick={(event) => onDocumentMenu({ element: event.currentTarget, documentIndex: index })}
      >
        <Ellipsis />
      </IconButton>
      {canModify(index) && (
        <IconButton
          label="Edit document"
          className="absolute top-8 right-1.5 opacity-50 group-hover:opacity-100 focus-visible:opacity-100"
          onClick={() => onEditDocument(index)}
        >
          <Pencil />
        </IconButton>
      )}
      {Object.entries(document).map(([key, value]) => (
        <Field
          key={key}
          name={key}
          value={value}
          depth={0}
          path={key}
          location={key}
          arrayElement={false}
          documentIndex={index}
        />
      ))}
    </article>
  );
}

export function DocumentList({ documents }: { documents: { [key: string]: EJson }[] }) {
  const compact = useDensity() === "compact";

  return (
    // No wider than a document is read: on a wide screen its buttons stay near its fields.
    <div className={cn("max-w-[1100px]", compact ? "space-y-1 p-2" : "space-y-2 p-3")}>
      {documents.map((document, index) => (
        <DocumentCard key={documentKey(document, index)} document={document} index={index} />
      ))}
    </div>
  );
}
