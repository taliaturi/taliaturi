import { useEffect, useState } from "react";
import type { CollectionTab } from "../features/explorer/useExplorer";
import { SHELL_TYPE, TOOL_TYPE } from "../features/explorer/useExplorer";
import { mongoApiService } from "../services/mongoApiService";
import { useTabStatus } from "./tabStatus";
import { LOCALE } from "../lib/format";

type ServerInfo = { version: string | null; topology: string };

// Read once per connection while the application runs: a server doesn't change what it is.
const known = new Map<string, Promise<ServerInfo | null>>();

function serverInfo(connectionId: string): Promise<ServerInfo | null> {
  let info = known.get(connectionId);
  if (!info) {
    info = mongoApiService.serverInfo(connectionId).catch(() => {
      // Asked again next time, in case it was only the connection that wasn't ready.
      known.delete(connectionId);
      return null;
    });
    known.set(connectionId, info);
  }
  return info;
}

const time = (at: number) => new Date(at).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });

// The status bar's part about the open tab: its server, and what it shows read when.
export function StatusOfTab({ tab, connectionName }: { tab: CollectionTab | null; connectionName: string }) {
  const [info, setInfo] = useState<{ connectionId: string; info: ServerInfo } | null>(null);
  const status = useTabStatus(tab?.id ?? null);
  const connectionId = tab?.connectionId ?? null;

  useEffect(() => {
    if (!connectionId) return;
    let cancelled = false;
    void serverInfo(connectionId).then((next) => {
      if (!cancelled && next) setInfo({ connectionId, info: next });
    });
    return () => {
      cancelled = true;
    };
  }, [connectionId]);

  if (!tab) return null;
  const server = info?.connectionId === tab.connectionId ? info.info : null;
  const where =
    tab.collection.type === SHELL_TYPE || tab.collection.type === TOOL_TYPE
      ? tab.database
      : `${tab.database}.${tab.collection.name}`;

  return (
    <span className="ml-3 flex min-w-0 items-center gap-3 overflow-hidden">
      <span className="truncate" title="The server of the open tab">
        {connectionName}
        {server && (
          <span className="text-subtle">
            {" · "}
            {server.topology}
            {server.version && ` · MongoDB ${server.version}`}
          </span>
        )}
      </span>
      <span className={where ? "truncate" : "hidden"}>
        {where}
        {status && (
          <span className="text-subtle" title={new Date(status.readAt).toLocaleString(LOCALE)}>
            {" · "}
            {status.shown} · read at {time(status.readAt)}
          </span>
        )}
      </span>
    </span>
  );
}
