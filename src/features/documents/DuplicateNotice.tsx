import { Search, X } from "lucide-react";
import { Fragment } from "react";
import { Button, IconButton } from "../../components/ui/button";
import type { Duplicate } from "../../services/mongoApiService";
import { ChipValue } from "./FilterBar";
import type { FilterState } from "./savedFilters";

// The filter that shows the documents holding the duplicated values.
export function duplicateFilter(duplicate: Duplicate): FilterState {
  return {
    conditions: Object.entries(duplicate.values).map(([field, value]) => ({ field, operator: "eq", value })),
    match: "all",
    sort: null,
  };
}

interface DuplicateNoticeProps {
  duplicate: Duplicate;
  onShow: (filter: FilterState) => void;
  onDismiss: () => void;
}

// Says which values a write or an index ran into, with a way to see the documents holding them.
export function DuplicateNotice({ duplicate, onShow, onDismiss }: DuplicateNoticeProps) {
  // A missing field counts as null in a unique index: the documents lack it rather than share a value.
  const missing = Object.values(duplicate.values).every((value) => value === null);
  const fields = Object.keys(duplicate.values).map((field, index) => (
    <Fragment key={field}>
      {index > 0 && " and "}
      <span className="font-mono">{field}</span>
    </Fragment>
  ));
  const values = Object.entries(duplicate.values).map(([field, value], index) => (
    <Fragment key={field}>
      {index > 0 && " and "}
      <span className="font-mono">{field}</span> <span className="font-mono">{<ChipValue value={value} />}</span>
    </Fragment>
  ));

  return (
    <div role="status" className="flex shrink-0 items-center gap-2 border-b bg-danger/10 py-1 pr-1.5 pl-3 text-xs">
      <p className="min-w-0 flex-1 truncate">
        {missing && duplicate.count !== null ? (
          <>
            {duplicate.count} documents have no {fields}. A unique index allows only one document without it; make it
            sparse or partial to leave them out.
          </>
        ) : missing && duplicate.holder !== null ? (
          <>
            The document with _id <span className="font-mono">{<ChipValue value={duplicate.holder} />}</span> has no{" "}
            {fields} either, and a unique index allows only one document without it.
          </>
        ) : duplicate.count !== null ? (
          <>
            {duplicate.count} documents share {values}.
          </>
        ) : duplicate.holder !== null ? (
          <>
            The document with _id <span className="font-mono">{<ChipValue value={duplicate.holder} />}</span> already has{" "}
            {values}.
          </>
        ) : (
          <>Another document already has {values}.</>
        )}
      </p>
      <Button variant="ghost" className="h-6 shrink-0 px-2 text-xs" onClick={() => onShow(duplicateFilter(duplicate))}>
        <Search className="size-3.5" />
        {duplicate.count !== null ? "Show them" : "Show it"}
      </Button>
      <IconButton label="Dismiss" className="size-6" onClick={onDismiss}>
        <X />
      </IconButton>
    </div>
  );
}
