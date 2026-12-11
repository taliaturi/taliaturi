import { Pause, Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { errorMessage, LOCALE } from "../../lib/format";
import { mongoApiService, type ServerMetrics } from "../../services/mongoApiService";
import { LineChart } from "./LineChart";
import { busiest, OPERATIONS, pointBetween, uptimeText, WINDOW, withPoint, type BusyCollection, type Point } from "./metrics";

const INTERVAL = 1000;
const OPERATION_LABELS: Record<(typeof OPERATIONS)[number], string> = {
  insert: "Inserts",
  query: "Queries",
  update: "Updates",
  delete: "Deletes",
  getmore: "Get more",
  command: "Commands",
};

const percent = (share: number) => (share >= 0.995 ? "100%" : share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`);

interface PerformanceDialogProps {
  connectionId: string;
  connectionName: string;
  onClose: () => void;
}

// What the server is doing now, read every second: operations, connections, memory, network, and
// the collections it spends its time on.
export function PerformanceDialog({ connectionId, connectionName, onClose }: PerformanceDialogProps) {
  const [points, setPoints] = useState<Point[]>([]);
  const [busy, setBusy] = useState<BusyCollection[] | null>(null);
  const [latest, setLatest] = useState<ServerMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const previous = useRef<ServerMetrics | null>(null);

  useEffect(() => {
    if (paused) return;
    let cancelled = false;
    let reading = false;

    const read = async () => {
      // A slow server is not asked again before it answered.
      if (reading) return;
      reading = true;
      try {
        const next = await mongoApiService.serverMetrics(connectionId);
        if (cancelled) return;
        const before = previous.current;
        if (before) {
          const point = pointBetween(before, next);
          // After a restart the counters start again: the chart does too.
          setPoints((list) => (point ? withPoint(list, point) : next.uptime < before.uptime ? [] : list));
        }
        setBusy(busiest(before, next));
        setLatest(next);
        previous.current = next;
        setError(null);
      } catch (cause) {
        if (!cancelled) setError(errorMessage(cause, "Failed to read the server's status"));
      } finally {
        reading = false;
      }
    };

    void read();
    const timer = window.setInterval(() => void read(), INTERVAL);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connectionId, paused]);

  const times = points.map((point) => point.at);
  const series = (values: (number | null)[], name: string, slot: number) => ({
    name,
    color: `var(--series-${slot})`,
    values,
  });

  return (
    <Dialog
      open
      onClose={onClose}
      wide="full"
      title={`Performance of ${connectionName}`}
      description="Read from the server every second; the charts show the last two minutes."
    >
      <div className="flex items-center gap-3 border-b px-5 py-2 text-xs text-muted">
        <span className="min-w-0 flex-1 truncate" role="status">
          {error ??
            (latest
              ? `Up for ${uptimeText(latest.uptime)} · ${latest.connections.toLocaleString(LOCALE)} connections open${
                  latest.availableConnections !== null
                    ? `, ${latest.availableConnections.toLocaleString(LOCALE)} more available`
                    : ""
                }`
              : "Reading…")}
        </span>
        <Button variant="ghost" className="h-7 px-2 text-xs" onClick={() => setPaused(!paused)}>
          {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
          {paused ? "Resume" : "Pause"}
        </Button>
      </div>

      <div data-fill className="grid max-h-[75vh] grid-cols-1 content-start gap-3 overflow-auto p-4 md:grid-cols-2">
        <div className="md:col-span-2">
          <LineChart
            title="Operations"
            unit="per second"
            times={times}
            window={WINDOW}
            series={OPERATIONS.map((name, index) =>
              series(
                points.map((point) => point.operations[name]),
                OPERATION_LABELS[name],
                index + 1,
              ),
            )}
          />
        </div>
        <LineChart
          title="Connections"
          unit="open"
          times={times}
          window={WINDOW}
          series={[
            series(
              points.map((point) => point.connections),
              "Connections",
              1,
            ),
          ]}
        />
        <LineChart
          title="Memory"
          unit="MB"
          times={times}
          window={WINDOW}
          series={[
            series(
              points.map((point) => point.residentMemory),
              "Resident",
              1,
            ),
            series(
              points.map((point) => point.virtualMemory),
              "Virtual",
              2,
            ),
          ]}
        />
        <LineChart
          title="Network"
          unit="KB per second"
          times={times}
          window={WINDOW}
          series={[
            series(
              points.map((point) => point.networkIn),
              "In",
              1,
            ),
            series(
              points.map((point) => point.networkOut),
              "Out",
              2,
            ),
          ]}
        />

        <section className="min-w-0 rounded-md border bg-elevated p-3 text-xs">
          <h3 className="mb-1 font-medium text-fg">Busiest collections</h3>
          {busy === null ? (
            <p className="text-muted">
              The server doesn't say how it spends its time: top runs only on a mongod, for users allowed to run it.
            </p>
          ) : busy.length === 0 ? (
            <p className="text-muted">No collection was used in the last second.</p>
          ) : (
            <table className="w-full">
              <thead className="text-left text-muted">
                <tr>
                  <th className="py-0.5 font-normal">Collection</th>
                  <th className="py-0.5 text-right font-normal">Time</th>
                  <th className="py-0.5 text-right font-normal">Reading</th>
                  <th className="py-0.5 text-right font-normal">Writing</th>
                  <th className="py-0.5 text-right font-normal">Operations</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {busy.map((entry) => (
                  <tr key={entry.ns} className="border-t">
                    <td className="max-w-48 truncate py-0.5 font-mono" title={entry.ns}>
                      {entry.ns}
                    </td>
                    <td className="py-0.5 text-right">{percent(entry.share)}</td>
                    <td className="py-0.5 text-right">{entry.readMillis.toFixed(1)} ms</td>
                    <td className="py-0.5 text-right">{entry.writeMillis.toFixed(1)} ms</td>
                    <td className="py-0.5 text-right">{entry.operations.toLocaleString(LOCALE)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </Dialog>
  );
}
