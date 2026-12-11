import { LoaderCircle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { IconButton } from "../../components/ui/button";
import { errorMessage } from "../../lib/format";
import { mongoApiService, type CollectionStats } from "../../services/mongoApiService";
import { formatCount, formatSize, StatTiles } from "./StatTiles";

interface CollectionStatsPanelProps {
  connectionId: string;
  database: string;
  collection: string;
}

export function CollectionStatsPanel({ connectionId, database, collection }: CollectionStatsPanelProps) {
  const [stats, setStats] = useState<CollectionStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const latestRequest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latestRequest.current;
    setLoading(true);

    try {
      const next = await mongoApiService.collectionStats(connectionId, database, collection);

      if (request === latestRequest.current) {
        setStats(next);
        setError(null);
      }
    } catch (cause) {
      if (request === latestRequest.current) setError(errorMessage(cause, "Failed to load the statistics"));
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, [connectionId, database, collection]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="max-w-3xl">
      <div className="mb-2 flex items-center gap-1">
        <h2 className="text-xs font-semibold tracking-wide text-muted uppercase">Statistics</h2>
        {loading && <LoaderCircle className="size-3.5 animate-spin text-subtle" />}
        <div className="flex-1" />
        <IconButton label="Refresh statistics" disabled={loading} onClick={() => void load()}>
          <RefreshCw />
        </IconButton>
      </div>

      {error && <p className="mb-2 font-mono text-xs break-words text-danger">{error}</p>}

      {stats && (
        <StatTiles
          stats={[
            { label: "Documents", value: formatCount(stats.documents) },
            { label: "Data size", value: formatSize(stats.dataSize), hint: "The documents, uncompressed" },
            { label: "Storage size", value: formatSize(stats.storageSize), hint: "What the documents take on disk" },
            { label: "Average document", value: formatSize(stats.averageDocumentSize) },
            { label: "Indexes", value: formatCount(stats.indexCount) },
            { label: "Index size", value: formatSize(stats.indexSize), hint: "What the indexes take on disk" },
            ...(stats.capped
              ? [
                  { label: "Capped at", value: formatSize(stats.maxSize) },
                  { label: "Maximum documents", value: stats.maxDocuments === null ? "No limit" : formatCount(stats.maxDocuments) },
                ]
              : []),
          ]}
        />
      )}
    </section>
  );
}
