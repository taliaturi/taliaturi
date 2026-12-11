import { ArrowRightToLine, CopyPlus, Pencil, X, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { IconButton } from "../components/ui/button";
import { MenuItem } from "../components/ui/menu-item";
import { Popover, PopoverAnchor, PopoverContent } from "../components/ui/popover";
import { CollectionIcon } from "../features/explorer/ExplorerTree";
import { tabTitle } from "../features/explorer/tabActions";
import type { CollectionTab } from "../features/explorer/useExplorer";
import { cn } from "../lib/cn";
import type { Environment } from "../services/mongoApiService";

interface TabBarProps {
  tabs: CollectionTab[];
  activeTabId: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onDuplicate: (id: string) => void;
  onCloseOthers: (id: string) => void;
  onCloseToTheRight: (id: string) => void;
  environmentOf: (connectionId: string) => Environment;
}

export function TabBar({
  tabs,
  activeTabId,
  onActivate,
  onClose,
  onRename,
  onDuplicate,
  onCloseOthers,
  onCloseToTheRight,
  environmentOf,
}: TabBarProps) {
  const [renaming, setRenaming] = useState<{ id: string; text: string } | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);

  const finishRename = (save: boolean) => {
    if (renaming && save) onRename(renaming.id, renaming.text);
    setRenaming(null);
  };

  // The tab just opened or chosen is brought into view: tools open at the end, past the right edge of a full row.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    strip.current
      ?.querySelector('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId, tabs.length]);

  const menuTab = menu ? tabs.find((tab) => tab.id === menu.id) : undefined;
  const choose = (action: (id: string) => void) => () => {
    if (menu) action(menu.id);
    setMenu(null);
  };

  return (
    // No scroll bar, which would take the height of the tabs; the wheel scrolls the row sideways instead.
    <div
      ref={strip}
      role="tablist"
      onWheel={(event) => {
        if (event.deltaY !== 0 && event.deltaX === 0) event.currentTarget.scrollLeft += event.deltaY;
      }}
      className="flex h-9 shrink-0 overflow-x-auto overflow-y-hidden border-b bg-panel select-none [scrollbar-width:none]"
    >
      {tabs.map((tab, index) => {
        const active = tab.id === activeTabId;
        const production = environmentOf(tab.connectionId) === "production";
        const editing = renaming?.id === tab.id;

        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={active}
            tabIndex={0}
            title={`${tab.tool ? tab.collection.name : `${tab.database}.${tab.collection.name}`}${tab.title ? ` (${tab.title})` : ""} · double-click to rename`}
            onClick={() => onActivate(tab.id)}
            onDoubleClick={() => setRenaming({ id: tab.id, text: tabTitle(tab) })}
            onAuxClick={(event) => event.button === 1 && onClose(tab.id)}
            onContextMenu={(event) => {
              event.preventDefault();
              setMenu({ id: tab.id, x: event.clientX, y: event.clientY });
            }}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onActivate(tab.id);
              } else if (event.key === "F2") {
                event.preventDefault();
                setRenaming({ id: tab.id, text: tabTitle(tab) });
              }
            }}
            className={cn(
              "group flex max-w-60 shrink-0 cursor-pointer items-center gap-1.5 border-r border-t-2 border-t-transparent pr-1.5 pl-3",
              active ? "border-t-accent bg-app text-fg" : "text-muted hover:bg-hover hover:text-fg",
              // Production tabs stand out whether or not they are the active one.
              production && "border-t-danger",
            )}
          >
            <CollectionIcon type={tab.collection.type} tool={tab.tool} />
            {editing ? (
              <input
                aria-label="Tab name"
                autoFocus
                value={renaming.text}
                onChange={(event) => setRenaming({ id: tab.id, text: event.target.value })}
                onFocus={(event) => event.target.select()}
                onBlur={() => finishRename(true)}
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === "Enter") finishRename(true);
                  if (event.key === "Escape") finishRename(false);
                }}
                className="h-6 w-32 rounded border bg-app px-1 text-xs text-fg focus:outline-none"
              />
            ) : (
              <span className={cn("truncate", tab.title && "italic")}>{tabTitle(tab)}</span>
            )}
            <span className="truncate text-xs text-subtle">{tab.database}</span>
            <IconButton
              label="Close tab"
              className={cn("size-5", !active && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")}
              onClick={(event) => {
                event.stopPropagation();
                onClose(tab.id);
              }}
            >
              <X />
            </IconButton>
            {menu?.id === tab.id && menuTab && (
              <Popover open onOpenChange={(open) => !open && setMenu(null)}>
                <PopoverAnchor
                  virtualRef={{ current: { getBoundingClientRect: () => new DOMRect(menu.x, menu.y, 0, 0) } }}
                />
                <PopoverContent
                  role="menu"
                  align="start"
                  className="w-52 p-1"
                  onClick={(event) => event.stopPropagation()}
                >
                  <MenuItem icon={<Pencil />} onSelect={choose((id) => setRenaming({ id, text: tabTitle(menuTab) }))}>
                    Rename…
                  </MenuItem>
                  <MenuItem icon={<CopyPlus />} onSelect={choose(onDuplicate)}>
                    Duplicate tab
                  </MenuItem>
                  <MenuItem icon={<X />} onSelect={choose(onClose)}>
                    Close
                  </MenuItem>
                  {tabs.length > 1 && (
                    <MenuItem icon={<XCircle />} onSelect={choose(onCloseOthers)}>
                      Close the other tabs
                    </MenuItem>
                  )}
                  {index < tabs.length - 1 && (
                    <MenuItem icon={<ArrowRightToLine />} onSelect={choose(onCloseToTheRight)}>
                      Close the tabs to the right
                    </MenuItem>
                  )}
                </PopoverContent>
              </Popover>
            )}
          </div>
        );
      })}
    </div>
  );
}
