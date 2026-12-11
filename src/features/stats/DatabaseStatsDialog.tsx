import { LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { errorMessage } from "../../lib/format";
import { mongoApiService, type DatabaseStats } from "../../services/mongoApiService";
import { formatCount, formatSize, StatTiles } from "./StatTiles";

interface DatabaseStatsDialogProps {
  connectionId: string;
  database: string;
  onClose: () => void;
}

const cell = "border-b px-3 py-1.5 text-right whitespace-nowrap";

export function DatabaseStatsDialog({ connectionId, database, onClose }: DatabaseStatsDialogProps) {
  const [stats, setStats] = useState<DatabaseStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .databaseStats(connectionId, database)
      .then((next) => {
        if (!cancelled) setStats(next);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorMessage(cause, "Failed to load the statistics"));
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId, database]);

  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={`Statistics of ${database}`}
      description="Sizes on disk and document counts, as the server reports them right now."
    >
      <div data-fill className="max-h-[65vh] space-y-4 overflow-y-auto px-5 py-4">
        {!stats && !error && (
          <p className="flex items-center gap-2 text-xs text-muted" role="status">
            <LoaderCircle className="size-3.5 animate-spin" />
            Reading the statistics…
          </p>
        )}

        {error && (
          <p className="font-mono text-xs break-words text-danger" role="alert">
            {error}
          </p>
        )}

        {stats && (
          <>
            <StatTiles
              stats={[
                { label: "Collections", value: formatCount(stats.collections) },
                { label: "Views", value: formatCount(stats.views) },
                { label: "Documents", value: formatCount(stats.documents) },
                { label: "Data size", value: formatSize(stats.dataSize), hint: "The documents, uncompressed" },
                { label: "Storage size", value: formatSize(stats.storageSize), hint: "What the documents take on disk" },
                { label: "Indexes", value: formatCount(stats.indexCount) },
                { label: "Index size", value: formatSize(stats.indexSize), hint: "What the indexes take on disk" },
                { label: "Total on disk", value: formatSize(stats.totalSize), hint: "Storage and indexes together" },
              ]}
            />

            {stats.breakdown.length > 0 && (
              <table className="w-full border-separate border-spacing-0 text-xs">
                <thead>
                  <tr className="text-muted">
                    <th className="border-b px-3 py-1.5 text-left font-medium">Collection</th>
                    <th className={`${cell} font-medium`}>Documents</th>
                    <th className={`${cell} font-medium`}>Data</th>
                    <th className={`${cell} font-medium`}>Storage</th>
                    <th className={`${cell} font-medium`}>Indexes</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.breakdown.map((entry) => (
                    <tr key={entry.name} className="hover:bg-hover">
                      <td className="max-w-64 truncate border-b px-3 py-1.5 font-mono" title={entry.name}>
                        {entry.name}
                        {entry.kind !== "collection" && (
                          <span className="ml-2 font-sans text-xs text-subtle">{entry.kind}</span>
                        )}
                      </td>
                      <td className={cell}>{formatCount(entry.stats?.documents ?? null)}</td>
                      <td className={cell}>{formatSize(entry.stats?.dataSize ?? null)}</td>
                      <td className={cell}>{formatSize(entry.stats?.storageSize ?? null)}</td>
                      <td className={cell}>{formatSize(entry.stats?.indexSize ?? null)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>
      <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
        <Button variant="primary" data-close onClick={onClose}>
          Close
        </Button>
      </div>
    </Dialog>
  );
}
