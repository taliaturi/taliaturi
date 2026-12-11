import { ConfirmDeleteDialog } from "../../components/ui/confirm-delete-dialog";
import { mongoApiService } from "../../services/mongoApiService";

interface DeleteDatabaseDialogProps {
  connectionId: string;
  database: string;
  onClose: () => void;
  // Called once the database is gone, so the tree and the open tabs can follow.
  onDeleted: () => void;
}

export function DeleteDatabaseDialog({ connectionId, database, onClose, onDeleted }: DeleteDatabaseDialogProps) {
  return (
    <ConfirmDeleteDialog
      name={database}
      title={`Delete ${database}`}
      description="Removes the database with all its collections, documents and indexes."
      warning="This cannot be undone. Export the database first if you might need its data again."
      confirmLabel="Delete database"
      onClose={onClose}
      onDelete={async () => {
        await mongoApiService.dropDatabase(connectionId, database);
        onDeleted();
      }}
    />
  );
}
