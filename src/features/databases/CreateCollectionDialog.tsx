import { useEffect, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/field";
import { errorMessage } from "../../lib/format";
import { mongoApiService } from "../../services/mongoApiService";
import { cappedLimits, collectionNameProblem } from "./collectionName";

interface CreateCollectionDialogProps {
  connectionId: string;
  database: string;
  onClose: () => void;
  // Called once the collection exists, so it can be listed.
  onCreated: () => void;
}

export function CreateCollectionDialog({ connectionId, database, onClose, onCreated }: CreateCollectionDialogProps) {
  const [name, setName] = useState("");
  const [capped, setCapped] = useState(false);
  const [sizeMb, setSizeMb] = useState("100");
  const [maxDocuments, setMaxDocuments] = useState("");
  // Names already taken in the database; empty until they are known, in which case the server has the last word.
  const [existing, setExisting] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    mongoApiService
      .getCollections(connectionId, database)
      .then((collections) => {
        if (!cancelled) setExisting(collections.map((collection) => collection.name));
      })
      .catch(() => {
        // The check for a name already in use is repeated when the collection is created.
      });

    return () => {
      cancelled = true;
    };
  }, [connectionId, database]);

  const limits = capped ? cappedLimits(sizeMb, maxDocuments) : null;
  const problem = collectionNameProblem(name, existing) ?? (limits && !limits.ok ? limits.error : null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (problem || saving) return;

    setSaving(true);
    setError(null);

    try {
      await mongoApiService.createCollection(connectionId, database, {
        name: name.trim(),
        capped: limits?.ok ? limits.value : null,
      });
      onCreated();
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to create the collection"));
      setSaving(false);
    }
  };

  return (
    <Dialog open onClose={() => !saving && onClose()} title="Create collection" description={`In the database ${database}.`}>
      <form onSubmit={(event) => void handleSubmit(event)}>
        <div className="space-y-3 px-5 py-4">
          <div>
            <Label htmlFor="new-collection-name">Collection name</Label>
            <Input
              id="new-collection-name"
              autoFocus
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setError(null);
              }}
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>

          <div className="space-y-2">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="size-3.5 accent-[var(--accent)]"
                checked={capped}
                onChange={(event) => setCapped(event.target.checked)}
              />
              Capped
              <span className="text-xs text-subtle">keeps a fixed amount of data, discarding the oldest documents</span>
            </label>
            {capped && (
              <div className="flex gap-2">
                <div className="min-w-0 flex-1">
                  <Label htmlFor="new-collection-size">Maximum size (MB)</Label>
                  <Input
                    id="new-collection-size"
                    inputMode="decimal"
                    value={sizeMb}
                    onChange={(event) => setSizeMb(event.target.value)}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <Label htmlFor="new-collection-max">Maximum documents (optional)</Label>
                  <Input
                    id="new-collection-max"
                    inputMode="numeric"
                    value={maxDocuments}
                    onChange={(event) => setMaxDocuments(event.target.value)}
                    placeholder="No limit"
                  />
                </div>
              </div>
            )}
          </div>

          <p className="min-h-5 text-xs break-words text-danger" role="status">
            {error ?? (name === "" ? null : problem)}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={problem !== null || saving}>
            {saving ? "Creating…" : "Create collection"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
