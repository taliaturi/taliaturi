import { ConfirmDeleteDialog } from "../../components/ui/confirm-delete-dialog";
import { mongoApiService, type CollectionInfo } from "../../services/mongoApiService";

interface DeleteCollectionDialogProps {
  connectionId: string;
  database: string;
  collection: CollectionInfo;
  // True when the database has no other collection, so it would not outlive this one.
  last: boolean;
  onClose: () => void;
  // Called once the collection is gone, so the tree and the open tabs can follow.
  onDeleted: () => void;
}

export function DeleteCollectionDialog({
  connectionId,
  database,
  collection,
  last,
  onClose,
  onDeleted,
}: DeleteCollectionDialogProps) {
  const view = collection.type === "View";

  return (
    <ConfirmDeleteDialog
      name={collection.name}
      title={`Delete ${collection.name}`}
      description={
        view
          ? `Removes the view from ${database}. The collections it reads from are not touched.`
          : `Removes the collection from ${database}, with all its documents and indexes.`
      }
      warning={
        <>
          This cannot be undone.
          {!view && " Export the collection's documents first if you might need them again."}
          {last && ` It is the only collection of ${database}: the database will disappear with it.`}
        </>
      }
      confirmLabel={view ? "Delete view" : "Delete collection"}
      onClose={onClose}
      onDelete={async () => {
        await mongoApiService.dropCollection(connectionId, database, collection.name);
        onDeleted();
      }}
    />
  );
}
