import { useEffect, useRef, useState, type PointerEvent } from "react";
import { compact, niceMax } from "./metrics";
import { LOCALE } from "../../lib/format";

export interface Series {
  name: string;
  // A CSS color, such as var(--series-1).
  color: string;
  values: (number | null)[];
}

interface LineChartProps {
  title: string;
  unit: string;
  // Milliseconds of each point, shared by the series.
  times: number[];
  series: Series[];
  // How many points the window holds, so that the lines grow from the right.
  window: number;
}

const HEIGHT = 132;
const PAD = { top: 8, right: 8, bottom: 18, left: 36 };

const clock = (time: number) =>
  new Date(time).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// Lines over the last minutes, with the latest value of each series beside its name and the values
// under the pointer in a tooltip.
export function LineChart({ title, unit, times, series, window }: LineChartProps) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(400);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(entry.contentRect.width, 160)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const values = series.flatMap((line) => line.values.filter((value): value is number => value !== null));
  const top = niceMax(Math.max(0, ...values));
  const plotWidth = width - PAD.left - PAD.right;
  const plotHeight = HEIGHT - PAD.top - PAD.bottom;
  // The newest point sits at the right edge; older ones step left.
  const x = (index: number) =>
    PAD.left + plotWidth - ((times.length - 1 - index) / Math.max(window - 1, 1)) * plotWidth;
  const y = (value: number) => PAD.top + plotHeight - (value / top) * plotHeight;

  const path = (line: Series) => {
    let text = "";
    let drawing = false;
    line.values.forEach((value, index) => {
      if (value === null) {
        drawing = false;
        return;
      }
      text += `${drawing ? "L" : "M"}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
      drawing = true;
    });
    return text;
  };

  const handleMove = (event: PointerEvent<SVGSVGElement>) => {
    if (times.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const offset = event.clientX - rect.left;
    const index = Math.round(times.length - 1 - ((PAD.left + plotWidth - offset) / plotWidth) * (window - 1));
    setHover(index >= 0 && index < times.length ? index : null);
  };

  const latest = times.length - 1;
  const shown = hover ?? latest;

  return (
    <figure className="min-w-0 rounded-md border bg-elevated p-3">
      <figcaption className="mb-1 flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-fg">{title}</span>
        <span className="text-xs text-subtle">{unit}</span>
      </figcaption>
      {series.length > 1 && (
        <ul className="mb-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted">
          {series.map((line) => (
            <li key={line.name} className="flex items-center gap-1">
              <span className="h-0.5 w-3 rounded-full" style={{ background: line.color }} />
              {line.name}
              <span className="text-fg tabular-nums">
                {shown >= 0 && line.values[shown] !== null && line.values[shown] !== undefined
                  ? compact(line.values[shown]!)
                  : "–"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {series.length === 1 && (
        <p className="mb-1 text-lg font-semibold text-fg tabular-nums">
          {shown >= 0 && series[0].values[shown] != null ? compact(series[0].values[shown]!) : "–"}
        </p>
      )}
      <div ref={box} className="relative">
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          aria-label={`${title}, ${unit}`}
          onPointerMove={handleMove}
          onPointerLeave={() => setHover(null)}
          className="block"
        >
          {[0, 0.5, 1].map((share) => (
            <g key={share}>
              <line
                x1={PAD.left}
                x2={PAD.left + plotWidth}
                y1={y(top * share)}
                y2={y(top * share)}
                stroke="var(--border)"
                strokeWidth={1}
              />
              <text
                x={PAD.left - 6}
                y={y(top * share)}
                dy="0.32em"
                textAnchor="end"
                className="fill-[var(--subtle)] text-[10px] tabular-nums"
              >
                {compact(top * share)}
              </text>
            </g>
          ))}
          <text x={PAD.left} y={HEIGHT - 4} className="fill-[var(--subtle)] text-[10px]">
            {Math.round(window / 60)} min ago
          </text>
          <text x={PAD.left + plotWidth} y={HEIGHT - 4} textAnchor="end" className="fill-[var(--subtle)] text-[10px]">
            now
          </text>
          {series.map((line) => (
            <path
              key={line.name}
              d={path(line)}
              fill="none"
              stroke={line.color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}
          {hover !== null && (
            <g>
              <line
                x1={x(hover)}
                x2={x(hover)}
                y1={PAD.top}
                y2={PAD.top + plotHeight}
                stroke="var(--muted)"
                strokeWidth={1}
              />
              {series.map((line) =>
                line.values[hover] == null ? null : (
                  <circle
                    key={line.name}
                    cx={x(hover)}
                    cy={y(line.values[hover]!)}
                    r={4}
                    fill={line.color}
                    stroke="var(--elevated)"
                    strokeWidth={2}
                  />
                ),
              )}
            </g>
          )}
        </svg>
        {hover !== null && (
          <div
            role="tooltip"
            className="pointer-events-none absolute top-1 rounded border bg-panel px-2 py-1 text-xs whitespace-nowrap text-fg shadow"
            style={x(hover) > width / 2 ? { right: width - x(hover) + 8 } : { left: x(hover) + 8 }}
          >
            <p className="text-subtle">{clock(times[hover])}</p>
            {series.map((line) => (
              <p key={line.name} className="flex items-center gap-1.5">
                <span className="size-2 rounded-full" style={{ background: line.color }} />
                {series.length > 1 && <span className="text-muted">{line.name}</span>}
                <span className="tabular-nums">{line.values[hover] == null ? "–" : compact(line.values[hover]!)}</span>
              </p>
            ))}
          </div>
        )}
      </div>
    </figure>
  );
}
