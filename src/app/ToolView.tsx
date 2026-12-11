import { InTabProvider } from "../components/ui/dialog";
import { BackupsDialog } from "../features/backups/BackupsDialog";
import type { CollectionTab } from "../features/explorer/useExplorer";
import { GridFsDialog } from "../features/gridfs/GridFsDialog";
import { OperationsDialog } from "../features/operations/OperationsDialog";
import { PerformanceDialog } from "../features/performance/PerformanceDialog";
import { ProfilerDialog } from "../features/profiler/ProfilerDialog";
import { RelationsDialog } from "../features/relations/RelationsDialog";
import { SchemaCompareDialog } from "../features/schema/SchemaCompareDialog";
import { DatabaseStatsDialog } from "../features/stats/DatabaseStatsDialog";
import { DatabaseUsersDialog } from "../features/users/DatabaseUsersDialog";
import type { DatabaseRef } from "../services/mongoApiService";
import { TabIdContext } from "./commands";

interface ToolViewProps {
  tab: CollectionTab;
  connectionName: string;
  production: boolean;
  // Writes are locked on this production connection.
  locked: boolean;
  onOpenCollection: (collection: string) => void;
  onOpenQuery: (collection: string, filter: string, sort: string) => void;
  onRestore: (path: string) => void;
  onSchemaChanged: (target: DatabaseRef) => void;
  onClose: () => void;
}

// A tool in a tab of its own: the same window it would be over the others, in the tab's place.
export function ToolView({ tab, connectionName, production, locked, ...actions }: ToolViewProps) {
  const { connectionId, database } = tab;
  const { onClose } = actions;

  const tool = (() => {
    switch (tab.tool) {
      case "performance":
        return <PerformanceDialog connectionId={connectionId} connectionName={connectionName} onClose={onClose} />;
      case "operations":
        return <OperationsDialog connectionId={connectionId} onClose={onClose} />;
      case "profiler":
        return (
          <ProfilerDialog
            connectionId={connectionId}
            database={database}
            production={production}
            onOpenFilter={actions.onOpenQuery}
            onClose={onClose}
          />
        );
      case "relations":
        return (
          <RelationsDialog
            connectionId={connectionId}
            database={database}
            onOpenCollection={actions.onOpenCollection}
            onClose={onClose}
          />
        );
      case "stats":
        return <DatabaseStatsDialog connectionId={connectionId} database={database} onClose={onClose} />;
      case "users":
        return <DatabaseUsersDialog connectionId={connectionId} database={database} onClose={onClose} />;
      case "files":
        return (
          <GridFsDialog
            connectionId={connectionId}
            database={database}
            production={production}
            locked={locked}
            onClose={onClose}
          />
        );
      case "backups":
        return (
          <BackupsDialog
            connectionId={connectionId}
            database={database}
            onRestore={actions.onRestore}
            onClose={onClose}
          />
        );
      case "compare":
        return (
          <SchemaCompareDialog
            connectionId={connectionId}
            database={database}
            onChanged={actions.onSchemaChanged}
            onClose={onClose}
          />
        );
      default:
        return null;
    }
  })();

  return (
    <TabIdContext.Provider value={tab.id}>
      <InTabProvider>{tool}</InTabProvider>
    </TabIdContext.Provider>
  );
}
