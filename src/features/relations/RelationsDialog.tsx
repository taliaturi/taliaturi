import { LoaderCircle, Maximize, RefreshCw, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type PointerEvent, type WheelEvent } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { cn } from "../../lib/cn";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type Diagram, type DiagramRelation } from "../../services/mongoApiService";
import { typeLabel } from "../distribution/distribution";
import { layout, type Point } from "./layout";

const WIDTH = 220;
const HEADER = 30;
const ROW = 18;
const FOOT = 8;

interface RelationsDialogProps {
  connectionId: string;
  database: string;
  onOpenCollection: (collection: string) => void;
  onClose: () => void;
}

const heightOf = (fields: number, more: number) => HEADER + Math.max(fields, 1) * ROW + (more > 0 ? ROW : 0) + FOOT;

function describeRelation(relation: DiagramRelation): string {
  if (relation.kind === "view") return `${relation.from} is a view of ${relation.to}`;
  if (relation.kind === "lookup") return `The view ${relation.from} joins ${relation.to}`;
  return `${relation.from}.${relation.field} refers to ${relation.to}${relation.many ? " (a list of them)" : ""}: ${relation.matched} of the ${relation.tried} values tried were found`;
}

// The collections of a database as boxes, and the references between them as arrows.
export function RelationsDialog({ connectionId, database, onOpenCollection, onClose }: RelationsDialogProps) {
  const [diagram, setDiagram] = useState<Diagram | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [positions, setPositions] = useState<Record<string, Point>>({});
  const [view, setView] = useState({ x: 0, y: 0, zoom: 1 });
  const [hovered, setHovered] = useState<DiagramRelation | null>(null);
  const drag = useRef<{ kind: "pan" | "box"; id?: string; startX: number; startY: number; origin: Point } | null>(null);
  const canvas = useRef<HTMLDivElement>(null);

  const load = () => {
    setLoading(true);
    setError(null);
    mongoApiService
      .relationDiagram(connectionId, database)
      .then(setDiagram)
      .catch((cause) => setError(errorMessage(cause, "Failed to read the collections")))
      .finally(() => setLoading(false));
  };

  useEffect(load, [connectionId, database]);

  const boxes = useMemo(
    () =>
      (diagram?.collections ?? []).map((box) => ({
        ...box,
        width: WIDTH,
        height: heightOf(box.fields.length, box.moreFields),
      })),
    [diagram],
  );

  // The whole drawing in the window, never larger than life.
  const fitTo = (placed: Record<string, Point>) => {
    const element = canvas.current;
    if (!element || boxes.length === 0) return;
    const right = Math.max(...boxes.map((box) => (placed[box.name]?.x ?? 0) + box.width)) + 48;
    const bottom = Math.max(...boxes.map((box) => (placed[box.name]?.y ?? 0) + box.height)) + 48;
    const zoom = Math.min(element.clientWidth / right, element.clientHeight / bottom, 1);
    setView({ x: 0, y: 0, zoom: Math.max(zoom, 0.2) });
  };
  const fit = () => fitTo(positions);

  // A fresh layout whenever the diagram is read again, fitted to the window.
  useEffect(() => {
    if (!diagram) return;
    const placed = layout(
      boxes.map((box) => ({ id: box.name, width: box.width, height: box.height })),
      diagram.relations.map((relation) => ({ from: relation.from, to: relation.to })),
    );
    setPositions(placed);
    fitTo(placed);
  }, [diagram, boxes]);

  const zoomBy = (factor: number) =>
    setView((current) => ({ ...current, zoom: Math.min(Math.max(current.zoom * factor, 0.2), 3) }));

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
  };

  const startDrag = (event: PointerEvent, kind: "pan" | "box", id?: string) => {
    event.stopPropagation();
    (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
    drag.current = {
      kind,
      id,
      startX: event.clientX,
      startY: event.clientY,
      origin: kind === "pan" ? { x: view.x, y: view.y } : { ...positions[id!] },
    };
  };

  const moveDrag = (event: PointerEvent) => {
    const current = drag.current;
    if (!current) return;
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    if (current.kind === "pan") {
      setView((state) => ({ ...state, x: current.origin.x + dx, y: current.origin.y + dy }));
    } else if (current.id) {
      setPositions((state) => ({
        ...state,
        [current.id!]: { x: current.origin.x + dx / view.zoom, y: current.origin.y + dy / view.zoom },
      }));
    }
  };

  // Where an arrow leaves a box: beside the field holding the reference when it is shown.
  const anchor = (relation: DiagramRelation) => {
    const source = boxes.find((box) => box.name === relation.from);
    const target = boxes.find((box) => box.name === relation.to);
    const from = positions[relation.from];
    const to = positions[relation.to];
    if (!source || !target || !from || !to) return null;

    const top = relation.field.split(".")[0];
    const row = source.fields.findIndex((field) => field.name === top);
    const fromY = from.y + (row >= 0 ? HEADER + row * ROW + ROW / 2 : HEADER / 2);
    const toY = to.y + HEADER / 2;
    const rightward = to.x + target.width / 2 >= from.x + source.width / 2;
    const fromX = rightward ? from.x + source.width : from.x;
    const toX = rightward ? to.x : to.x + target.width;
    return { fromX, fromY, toX, toY, rightward };
  };

  const pathOf = (relation: DiagramRelation) => {
    const point = anchor(relation);
    if (!point) return null;
    if (relation.from === relation.to) {
      // A reference to the same collection loops around its right side.
      const box = boxes.find((entry) => entry.name === relation.from)!;
      const x = positions[relation.from].x + box.width;
      return {
        d: `M${x},${point.fromY} C${x + 60},${point.fromY} ${x + 60},${point.toY} ${x},${point.toY}`,
        labelX: x + 50,
        labelY: (point.fromY + point.toY) / 2,
      };
    }
    const bend = Math.max(Math.abs(point.toX - point.fromX) / 2, 40) * (point.rightward ? 1 : -1);
    return {
      d: `M${point.fromX},${point.fromY} C${point.fromX + bend},${point.fromY} ${point.toX - bend},${point.toY} ${point.toX},${point.toY}`,
      labelX: (point.fromX + point.toX) / 2,
      labelY: (point.fromY + point.toY) / 2 - 4,
    };
  };

  const width = Math.max(800, ...boxes.map((box) => (positions[box.name]?.x ?? 0) + box.width + 120));
  const height = Math.max(500, ...boxes.map((box) => (positions[box.name]?.y ?? 0) + box.height + 80));
  const references = diagram?.relations.filter((relation) => relation.kind === "reference").length ?? 0;

  return (
    <Dialog
      open
      onClose={onClose}
      wide="full"
      title={`Relations in ${database}`}
      description="Found from the data: a field whose values are the _id of another collection's documents refers to it. Views show the collections they read and join. Drag the boxes, scroll to zoom, double-click a collection to open it."
    >
      <div className="flex items-center gap-2 border-b px-5 py-2 text-xs">
        <span className="min-w-0 flex-1 truncate text-muted" role="status">
          {loading
            ? "Sampling the collections…"
            : (error ??
              (diagram &&
                `${diagram.collections.length} collections, ${references} reference${references === 1 ? "" : "s"} found${
                  diagram.partial ? ". Not every collection was looked at in time: the diagram is partial." : ""
                }`))}
        </span>
        <IconButton label="Zoom out" onClick={() => zoomBy(1 / 1.2)}>
          <ZoomOut />
        </IconButton>
        <span className="w-10 text-center text-muted tabular-nums">{Math.round(view.zoom * 100)}%</span>
        <IconButton label="Zoom in" onClick={() => zoomBy(1.2)}>
          <ZoomIn />
        </IconButton>
        <IconButton label="Fit the diagram in the window" onClick={fit}>
          <Maximize />
        </IconButton>
        <Button variant="ghost" className="h-7 px-2 text-xs" disabled={loading} onClick={load}>
          {loading ? <LoaderCircle className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          Look again
        </Button>
      </div>

      <div
        ref={canvas}
        data-fill
        className="relative h-[68vh] cursor-grab overflow-hidden bg-app active:cursor-grabbing"
        onWheel={handleWheel}
        onPointerDown={(event) => startDrag(event, "pan")}
        onPointerMove={moveDrag}
        onPointerUp={() => (drag.current = null)}
      >
        {diagram && diagram.collections.length === 0 && (
          <p className="p-5 text-xs text-muted">The database holds no collections.</p>
        )}
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`Diagram of the collections of ${database}`}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`, transformOrigin: "0 0" }}
          className="select-none"
        >
          <defs>
            <marker
              id="relation-arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L10,5 L0,10 z" fill="var(--accent)" />
            </marker>
            <marker
              id="relation-arrow-muted"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L10,5 L0,10 z" fill="var(--muted)" />
            </marker>
          </defs>

          {(diagram?.relations ?? []).map((relation, index) => {
            const path = pathOf(relation);
            if (!path) return null;
            const reference = relation.kind === "reference";
            const active = hovered === relation;
            return (
              <g key={`${relation.from}:${relation.field}:${relation.to}:${index}`}>
                <path
                  d={path.d}
                  fill="none"
                  stroke={reference ? "var(--accent)" : "var(--muted)"}
                  strokeWidth={active ? 3 : 2}
                  strokeDasharray={reference ? undefined : "5 4"}
                  markerEnd={`url(#${reference ? "relation-arrow" : "relation-arrow-muted"})`}
                />
                {/* A wider invisible line is easier to point at. */}
                <path
                  d={path.d}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={12}
                  onPointerEnter={() => setHovered(relation)}
                  onPointerLeave={() => setHovered(null)}
                >
                  <title>{describeRelation(relation)}</title>
                </path>
                <text
                  x={path.labelX}
                  y={path.labelY}
                  textAnchor="middle"
                  className={cn("text-[10px]", active ? "fill-[var(--fg)]" : "fill-[var(--muted)]")}
                  style={{ paintOrder: "stroke", stroke: "var(--bg)", strokeWidth: 4 }}
                >
                  {relation.kind === "reference" ? `${relation.field}${relation.many ? " [ ]" : ""}` : relation.field}
                </text>
              </g>
            );
          })}

          {boxes.map((box) => {
            const position = positions[box.name];
            if (!position) return null;
            return (
              <g
                key={box.name}
                transform={`translate(${position.x}, ${position.y})`}
                className="cursor-move"
                onPointerDown={(event) => startDrag(event, "box", box.name)}
                onDoubleClick={() => onOpenCollection(box.name)}
              >
                <title>
                  {box.kind === "view"
                    ? `View ${box.name}`
                    : `${box.name}${box.documents !== null ? `, about ${box.documents.toLocaleString(LOCALE)} documents` : ""}`}
                </title>
                <rect
                  width={box.width}
                  height={box.height}
                  rx={6}
                  fill="var(--elevated)"
                  stroke={box.kind === "view" ? "var(--muted)" : "var(--border)"}
                  strokeDasharray={box.kind === "view" ? "5 4" : undefined}
                />
                <rect width={box.width} height={HEADER} rx={6} fill="var(--panel)" />
                <rect y={HEADER - 6} width={box.width} height={6} fill="var(--panel)" />
                <text x={10} y={19} className="fill-[var(--fg)] text-[12px] font-semibold">
                  {box.name.length > 24 ? `${box.name.slice(0, 23)}…` : box.name}
                </text>
                <text x={box.width - 10} y={19} textAnchor="end" className="fill-[var(--subtle)] text-[10px]">
                  {box.kind === "view" ? "view" : box.documents !== null ? box.documents.toLocaleString(LOCALE) : ""}
                </text>
                {box.fields.length === 0 && box.kind === "view" && (
                  <text x={10} y={HEADER + ROW / 2 + 4} className="fill-[var(--subtle)] text-[11px]">
                    Shows other collections
                  </text>
                )}
                {box.fields.map((field, index) => {
                  const referring = diagram?.relations.some(
                    (relation) => relation.from === box.name && relation.field.split(".")[0] === field.name,
                  );
                  return (
                    <g key={field.name} transform={`translate(0, ${HEADER + index * ROW})`}>
                      <text
                        x={10}
                        y={13}
                        className={cn("font-mono text-[11px]", referring ? "fill-[var(--accent)]" : "fill-[var(--fg)]")}
                      >
                        {field.name.length > 20 ? `${field.name.slice(0, 19)}…` : field.name}
                      </text>
                      <text x={box.width - 10} y={13} textAnchor="end" className="fill-[var(--subtle)] text-[10px]">
                        {typeLabel(field.kind)}
                      </text>
                    </g>
                  );
                })}
                {box.moreFields > 0 && (
                  <text x={10} y={HEADER + box.fields.length * ROW + 13} className="fill-[var(--subtle)] text-[10px]">
                    {box.moreFields} more field{box.moreFields === 1 ? "" : "s"}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        {hovered && (
          <p className="pointer-events-none absolute bottom-3 left-3 max-w-[80%] rounded border bg-panel px-2 py-1 text-xs shadow">
            {describeRelation(hovered)}
          </p>
        )}
      </div>
    </Dialog>
  );
}
