import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

interface MenuItemProps {
  icon: ReactNode;
  children: ReactNode;
  onSelect: () => void;
  // "danger" marks a destructive action.
  tone?: "default" | "danger";
}

export function MenuItem({ icon, children, onSelect, tone = "default" }: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onSelect}
      className={cn(
        "flex h-7 w-full items-center gap-2 rounded px-2 text-left text-xs [&>svg]:size-3.5 [&>svg]:shrink-0",
        tone === "danger"
          ? "text-danger hover:bg-danger/10 focus-visible:bg-danger/10"
          : "hover:bg-hover focus-visible:bg-hover [&>svg]:text-muted",
      )}
    >
      {icon}
      <span className="flex min-w-0 items-center gap-1.5 truncate">{children}</span>
    </button>
  );
}
