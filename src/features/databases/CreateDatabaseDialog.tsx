import { useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { errorMessage } from "../../lib/format";
import { mongoApiService } from "../../services/mongoApiService";
import { databaseNameProblem } from "../clone/databaseName";
import { collectionNameProblem } from "./collectionName";

interface CreateDatabaseDialogProps {
  connectionId: string;
  // Names of the databases of the connection, to keep the new one from clashing.
  existing: string[];
  onClose: () => void;
  // Called once the database exists, so it can be listed.
  onCreated: () => void;
}

export function CreateDatabaseDialog({ connectionId, existing, onClose, onCreated }: CreateDatabaseDialogProps) {
  const [database, setDatabase] = useState("");
  const [collection, setCollection] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const problem = databaseNameProblem(database, existing) ?? collectionNameProblem(collection, []);
  const untouched = database === "" && collection === "";

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (problem || saving) return;

    setSaving(true);
    setError(null);

    try {
      await mongoApiService.createDatabase(connectionId, database.trim(), collection.trim());
      onCreated();
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to create the database"));
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => !saving && onClose()}
      title="Create database"
      description="A MongoDB database exists only while it holds a collection, so it is created with its first one."
    >
      <form onSubmit={(event) => void handleSubmit(event)}>
        <div className="space-y-3 px-5 py-4">
          <div>
            <Label htmlFor="new-database-name">Database name</Label>
            <Input
              id="new-database-name"
              autoFocus
              value={database}
              onChange={(event) => {
                setDatabase(event.target.value);
                setError(null);
              }}
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>
          <div>
            <Label htmlFor="new-database-collection">First collection</Label>
            <Input
              id="new-database-collection"
              value={collection}
              onChange={(event) => {
                setCollection(event.target.value);
                setError(null);
              }}
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>
          <p className="min-h-5 text-xs break-words text-danger" role="status">
            {error ?? (untouched ? null : problem)}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={problem !== null || saving}>
            {saving ? "Creating…" : "Create database"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
