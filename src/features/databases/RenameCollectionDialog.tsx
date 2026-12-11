import { useEffect, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { errorMessage } from "../../lib/format";
import { mongoApiService } from "../../services/mongoApiService";
import { collectionNameProblem } from "./collectionName";

interface RenameCollectionDialogProps {
  connectionId: string;
  database: string;
  collection: string;
  onClose: () => void;
  // Called once the collection has its new name.
  onRenamed: (newName: string) => void;
}

export function RenameCollectionDialog({
  connectionId,
  database,
  collection,
  onClose,
  onRenamed,
}: RenameCollectionDialogProps) {
  const [name, setName] = useState(collection);
  // Names already taken in the database; empty until they are known, in which case the server has the last word.
  const [existing, setExisting] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .getCollections(connectionId, database)
      .then((collections) => {
        if (!cancelled) setExisting(collections.map((other) => other.name).filter((other) => other !== collection));
      })
      .catch(() => {
        // The server refuses a name already in use anyway.
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId, database, collection]);

  const unchanged = name.trim() === collection;
  const problem = unchanged ? null : collectionNameProblem(name, existing);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (unchanged || problem || saving) return;

    setSaving(true);
    setError(null);

    try {
      await mongoApiService.renameCollection(connectionId, database, collection, name.trim());
      onRenamed(name.trim());
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to rename the collection"));
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => !saving && onClose()}
      title="Rename collection"
      description={`${collection}, in the database ${database}. Its documents, indexes and saved filters move with it.`}
    >
      <form onSubmit={(event) => void handleSubmit(event)}>
        <div className="space-y-3 px-5 py-4">
          <div>
            <Label htmlFor="rename-collection-name">New name</Label>
            <Input
              id="rename-collection-name"
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setError(null);
              }}
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>
          <p className="min-h-5 text-xs break-words text-danger" role="status">
            {error ?? problem}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={unchanged || problem !== null || saving}>
            {saving ? "Renaming…" : "Rename"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
