import { formatBytes, LOCALE } from "../../lib/format";

export const formatCount = (value: number | null) => (value === null ? "—" : Math.round(value).toLocaleString(LOCALE));
export const formatSize = (value: number | null) => (value === null ? "—" : formatBytes(value));

interface StatTilesProps {
  stats: { label: string; value: string; hint?: string }[];
}

// A row of figures, each with its name underneath.
export function StatTiles({ stats }: StatTilesProps) {
  return (
    <dl className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2">
      {stats.map(({ label, value, hint }) => (
        <div key={label} title={hint} className="rounded-md border bg-panel px-3 py-2">
          <dd className="truncate text-base font-semibold">{value}</dd>
          <dt className="truncate text-xs text-muted">{label}</dt>
        </div>
      ))}
    </dl>
  );
}
