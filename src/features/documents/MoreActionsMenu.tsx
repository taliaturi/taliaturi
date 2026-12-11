import { ArrowLeftRight, BarChartHorizontal, ChevronDown, Code, CopyPlus, Replace, ShieldCheck } from "lucide-react";
import { useState, type ReactNode } from "react";
import { MenuItem } from "../../components/ui/menu-item";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover";

interface MoreActionsMenuProps {
  // Absent on a view or another collection that can't be written to.
  onChangeMany?: () => void;
  onCopy: () => void;
  onSync: () => void;
  onQuality: () => void;
  onDistribution: () => void;
  onCode: () => void;
}

function Heading({ children }: { children: ReactNode }) {
  return <p className="px-2 pt-1.5 pb-0.5 text-xs font-medium text-subtle">{children}</p>;
}

// The actions on the documents of the current filter that are used less often than inserting,
// importing and exporting, kept out of the toolbar so that it fits a small screen.
export function MoreActionsMenu({
  onChangeMany,
  onCopy,
  onSync,
  onQuality,
  onDistribution,
  onCode,
}: MoreActionsMenuProps) {
  const [open, setOpen] = useState(false);

  const item = (icon: ReactNode, label: string, hint: string, action: () => void) => (
    <MenuItem
      icon={icon}
      onSelect={() => {
        setOpen(false);
        action();
      }}
    >
      <span className="flex min-w-0 flex-col py-1 leading-tight">
        <span>{label}</span>
        <span className="truncate text-xs text-subtle">{hint}</span>
      </span>
    </MenuItem>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="More actions on the documents matching the current filter"
          aria-pressed={open}
          aria-label="More"
          className="flex h-6 shrink-0 items-center gap-1 rounded border px-1.5 hover:bg-hover hover:text-fg @min-[62rem]:mr-2"
        >
          <span className="hidden @min-[62rem]:inline">More</span>
          <ChevronDown className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent role="menu" align="end" className="w-72 p-1 [&_[role=menuitem]]:h-auto">
        <Heading>Documents</Heading>
        {onChangeMany &&
          item(
            <Replace />,
            "Update many documents…",
            "Set, rename, remove or convert a field in all of them",
            onChangeMany,
          )}
        {item(<CopyPlus />, "Copy to another collection…", "On this or another connection", onCopy)}
        {item(<ArrowLeftRight />, "Compare and sync…", "With the documents of another collection", onSync)}
        <div className="my-1 border-t" />
        <Heading>Analyze</Heading>
        {item(<ShieldCheck />, "Check data quality…", "Missing, empty, mixed and repeated values", onQuality)}
        {item(<BarChartHorizontal />, "Value distribution…", "How a field's values are spread", onDistribution)}
        <div className="my-1 border-t" />
        {item(<Code />, "Show as code…", "The filter and sort for Node.js, Python, Java or C#", onCode)}
      </PopoverContent>
    </Popover>
  );
}
