import { createContext, useContext } from "react";
import type { ConnectionSummary } from "../services/mongoApiService";

// What views deep in the app need from the explorer, without the explorer passed down to them.
export interface Workspace {
  connections: ConnectionSummary[];
  // Connects first when needed, the same way the sidebar does. Resolves to whether it is connected.
  ensureConnected: (connectionId: string) => Promise<boolean>;
  // Reads a connection's databases and a database's collections again, after something created one.
  refreshTree: (connectionId: string, database: string) => Promise<void>;
  // Opens a collection in its tab, showing all its documents.
  openCollection: (connectionId: string, database: string, collection: string) => void;
}

export const WorkspaceContext = createContext<Workspace | null>(null);

// Absent outside the app shell, e.g. in a view rendered on its own.
export const useWorkspace = () => useContext(WorkspaceContext);

export const connectionName = (workspace: Workspace | null, connectionId: string) =>
  workspace?.connections.find((connection) => connection.id === connectionId)?.name ?? "Unknown connection";
