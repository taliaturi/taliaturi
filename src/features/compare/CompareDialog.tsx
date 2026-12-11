import { ArrowLeftRight, LoaderCircle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { cn } from "../../lib/cn";
import { classify, summarize as summarizeValue, TONE_CLASS } from "../../lib/ejson";
import { errorMessage } from "../../lib/format";
import { mongoApiService, type EJson } from "../../services/mongoApiService";
import { ChipValue } from "../documents/FilterBar";
import { connectionName, useWorkspace } from "../../app/workspace";
import type { CompareSide } from "./compareContext";
import { diffDocuments, differencesOnly, summarize, typeOf, type DiffRow, type DiffStatus } from "./diff";

type Document = { [key: string]: EJson };

type Loaded =
  | { status: "loading" }
  | { status: "error"; message: string }
  // A side is null when no document has its _id any more.
  | { status: "ready"; left: Document | null; right: Document | null; stale: boolean };

const MAX_TEXT = 2000;

const ROW_TONE: Record<DiffStatus, string> = {
  same: "",
  changed: "bg-warning/10",
  left: "bg-danger/10",
  right: "bg-accent/10",
};

const MARK: Record<DiffStatus, string> = {
  same: "",
  changed: "border-l-warning",
  left: "border-l-danger",
  right: "border-l-accent",
};

// Reads a side's document again, so that the comparison shows what is in the database now.
async function read(side: CompareSide, ensureConnected: (id: string) => Promise<boolean>): Promise<Document | null> {
  if (!(await ensureConnected(side.connectionId))) {
    throw new Error("Could not connect. The connection shows why in the sidebar.");
  }

  const page = await mongoApiService.findDocuments(side.connectionId, side.database, side.collection, {
    filter: JSON.stringify({ _id: side.id }),
    sort: "",
    skip: 0,
    limit: 1,
  });

  return page.documents[0] ?? null;
}

function Value({ row, side }: { row: DiffRow; side: "left" | "right" }) {
  const value = row[side];

  if (value === undefined) {
    return <span className="font-sans text-subtle italic">not present</span>;
  }

  const classified = classify(value);
  // Shown when the types differ, as values such as Int32 1 and Int64 1 read the same.
  const type = row.typeChanged && <span className="ml-2 font-sans text-xs text-warning">{typeOf(value)}</span>;

  if (classified.kind !== "scalar") {
    const count = classified.kind === "object" ? classified.entries.length : classified.items.length;
    const noun = classified.kind === "object" ? (count === 1 ? "field" : "fields") : count === 1 ? "item" : "items";
    // A container on both sides has its fields as the next rows; on one side only, it is shown whole.
    return row.container ? (
      <span className="text-subtle">
        {classified.kind === "object" ? "{ }" : "[ ]"} {count} {noun}
      </span>
    ) : (
      <span className="break-all whitespace-pre-wrap text-muted">
        {truncate(JSON.stringify(value, null, 1))}
        {type}
      </span>
    );
  }

  return (
    <span className={cn("break-all whitespace-pre-wrap", TONE_CLASS[classified.tone])}>
      {truncate(summarizeValue(classified))}
      {type}
    </span>
  );
}

const truncate = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);

function SideTitle({ side, label }: { side: CompareSide; label: string }) {
  const name = connectionName(useWorkspace(), side.connectionId);

  return (
    <div className="min-w-0 px-3 py-2">
      <p className="truncate text-xs font-semibold tracking-wide text-subtle uppercase">{label}</p>
      <p className="truncate" title={`${name} · ${side.database}.${side.collection}`}>
        <span className="font-medium">{name}</span>
        <span className="text-muted">
          {" "}
          · {side.database}.{side.collection}
        </span>
      </p>
      <p className="truncate font-mono text-muted">
        <span className="font-sans">_id </span>
        <ChipValue value={side.id} />
      </p>
    </div>
  );
}

interface CompareDialogProps {
  left: CompareSide;
  right: CompareSide;
  onClose: () => void;
}

// Two documents side by side, field by field, with what differs marked.
export function CompareDialog({ left: initialLeft, right: initialRight, onClose }: CompareDialogProps) {
  const workspace = useWorkspace();
  const ensureConnected = workspace?.ensureConnected;
  const [sides, setSides] = useState({ left: initialLeft, right: initialRight });
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [onlyDifferences, setOnlyDifferences] = useState(true);
  const [nonce, setNonce] = useState(0);

  const load = useCallback(
    async (isCancelled: () => boolean) => {
      setLoaded({ status: "loading" });

      try {
        const connect = ensureConnected ?? (async () => true);
        const [left, right] = await Promise.all([read(sides.left, connect), read(sides.right, connect)]);
        if (!isCancelled()) setLoaded({ status: "ready", left, right, stale: false });
      } catch (cause) {
        if (isCancelled()) return;
        // Documents read earlier are still worth comparing when they can't be read again.
        if (sides.left.snapshot && sides.right.snapshot) {
          setLoaded({ status: "ready", left: sides.left.snapshot, right: sides.right.snapshot, stale: true });
        } else {
          setLoaded({ status: "error", message: errorMessage(cause, "Failed to read the documents") });
        }
      }
    },
    [sides, ensureConnected],
  );

  useEffect(() => {
    let cancelled = false;
    void load(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [load, nonce]);

  const rows = useMemo(
    () => (loaded.status === "ready" && loaded.left && loaded.right ? diffDocuments(loaded.left, loaded.right) : []),
    [loaded],
  );
  const counts = summarize(rows);
  const differences = counts.changed + counts.onlyLeft + counts.onlyRight;
  const shown = onlyDifferences ? differencesOnly(rows) : rows;

  const swap = () => {
    setSides({ left: sides.right, right: sides.left });
  };

  const missing =
    loaded.status === "ready" && (!loaded.left || !loaded.right)
      ? [!loaded.left && sides.left, !loaded.right && sides.right].filter((side): side is CompareSide => !!side)
      : [];

  return (
    <Dialog
      open
      onClose={onClose}
      wide="full"
      title="Compare documents"
      description="Field by field, with what differs marked."
    >
      <div className="flex max-h-[min(44rem,calc(100vh-140px))] flex-col text-xs">
        <div className="grid shrink-0 grid-cols-[200px_1fr_1fr] border-b">
          <div className="flex items-center gap-1 px-3">
            <Button variant="ghost" className="h-6 px-2 text-xs" onClick={swap} title="Swap the two sides">
              <ArrowLeftRight className="size-3.5" />
              Swap
            </Button>
            <Button
              variant="ghost"
              className="h-6 px-2 text-xs"
              disabled={loaded.status === "loading"}
              onClick={() => setNonce((value) => value + 1)}
              title="Read both documents again"
            >
              <RefreshCw className="size-3.5" />
              Refresh
            </Button>
          </div>
          <div className="border-l">
            <SideTitle side={sides.left} label="Left" />
          </div>
          <div className="border-l">
            <SideTitle side={sides.right} label="Right" />
          </div>
        </div>

        {loaded.status === "loading" && (
          <p className="flex items-center gap-1.5 px-5 py-4 text-muted">
            <LoaderCircle className="size-3.5 animate-spin" />
            Reading both documents…
          </p>
        )}
        {loaded.status === "error" && <p className="px-5 py-4 break-words text-danger">{loaded.message}</p>}

        {missing.length > 0 && (
          <div className="px-5 py-4 text-muted">
            {missing.map((side) => {
              const name = workspace?.connections.find((connection) => connection.id === side.connectionId)?.name;
              return (
                <p key={side === sides.left ? "left" : "right"}>
                  {side === sides.left ? "Left" : "Right"}: no document with this _id in {name ? `${name}, ` : ""}
                  {side.database}.{side.collection}.
                </p>
              );
            })}
          </div>
        )}

        {loaded.status === "ready" && missing.length === 0 && (
          <>
            <div className="flex shrink-0 items-center gap-3 border-b px-3 py-2">
              <p className="flex-1">
                {differences === 0 ? (
                  <span className="text-accent">The documents are identical.</span>
                ) : (
                  <>
                    {counts.changed > 0 && (
                      <span className="mr-3 text-warning">
                        {counts.changed === 1 ? "1 value differs" : `${counts.changed} values differ`}
                      </span>
                    )}
                    {counts.onlyLeft > 0 && (
                      <span className="mr-3 text-danger">{plural(counts.onlyLeft, "field")} only on the left</span>
                    )}
                    {counts.onlyRight > 0 && (
                      <span className="text-accent">{plural(counts.onlyRight, "field")} only on the right</span>
                    )}
                  </>
                )}
                {loaded.stale && (
                  <span className="ml-3 text-subtle">As read earlier: they couldn't be read again.</span>
                )}
              </p>
              <label className="flex cursor-pointer items-center gap-1.5 text-muted">
                <input
                  type="checkbox"
                  checked={onlyDifferences}
                  onChange={(event) => setOnlyDifferences(event.target.checked)}
                  className="accent-[var(--accent)]"
                />
                Only differences
              </label>
            </div>

            <div
              className="min-h-0 flex-1 overflow-y-auto font-mono"
              role="table"
              aria-label="Fields of both documents"
            >
              {shown.length === 0 && (
                <p className="px-5 py-4 font-sans text-muted">
                  Nothing differs. Untick "Only differences" to see every field.
                </p>
              )}
              {shown.map((row) => (
                <div
                  key={row.path}
                  role="row"
                  data-status={row.status}
                  className={cn(
                    "grid grid-cols-[200px_1fr_1fr] border-b border-l-2 border-l-transparent",
                    ROW_TONE[row.status],
                    MARK[row.status],
                  )}
                >
                  <div
                    role="cell"
                    className="truncate px-3 py-1 text-muted"
                    style={{ paddingLeft: 12 + row.depth * 14 }}
                    title={row.path}
                  >
                    {row.key}
                  </div>
                  <div role="cell" className="min-w-0 border-l px-3 py-1">
                    <Value row={row} side="left" />
                  </div>
                  <div role="cell" className="min-w-0 border-l px-3 py-1">
                    <Value row={row} side="right" />
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

const plural = (count: number, noun: string) => `${count} ${count === 1 ? noun : `${noun}s`}`;
