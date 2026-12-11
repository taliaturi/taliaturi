import { CircleAlert, LoaderCircle, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Input, Textarea } from "../../components/ui/field";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { formatShell, parseShell, ShellSyntaxError } from "../../lib/shellSyntax";
import { mongoApiService, type SearchIndexes } from "../../services/mongoApiService";
import { describeStatus, newIndexProblem, TEMPLATES, type SearchKind } from "./searchIndexes";

interface SearchIndexesPanelProps {
  connectionId: string;
  database: string;
  collection: string;
  locked: boolean;
}

// While editing: a new index, or the definition of an existing one.
type Draft = { name: string; kind: SearchKind; definition: string; existing: boolean };

const TONES = { ready: "text-accent", working: "text-warning", failed: "text-danger" };

// The Atlas Search and Vector Search indexes of a collection, where the server has them.
export function SearchIndexesPanel({ connectionId, database, collection, locked }: SearchIndexesPanelProps) {
  const [confirm, confirmDialog] = useConfirm();
  const [listing, setListing] = useState<SearchIndexes | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    mongoApiService
      .listSearchIndexes(connectionId, database, collection)
      .then((next) => {
        setListing(next);
        setError(null);
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to list the search indexes")))
      .finally(() => setLoading(false));
  }, [connectionId, database, collection]);

  useEffect(load, [load]);

  // Indexes being built are asked about again, so that their status follows.
  const working = listing?.indexes.some((index) => describeStatus(index.status, index.queryable).tone === "working");
  useEffect(() => {
    if (!working) return;
    const timer = window.setTimeout(load, 5000);
    return () => window.clearTimeout(timer);
  }, [working, listing, load]);

  const save = async () => {
    if (!draft) return;
    const problem = draft.existing
      ? null
      : newIndexProblem(draft.name, listing?.indexes.map((index) => index.name) ?? []);
    if (problem) {
      setError(problem);
      return;
    }
    let definition: string;
    try {
      definition = JSON.stringify(parseShell(draft.definition));
    } catch (cause) {
      setError(cause instanceof ShellSyntaxError ? cause.message : String(cause));
      return;
    }

    setSaving(true);
    try {
      if (draft.existing) {
        await mongoApiService.updateSearchIndex(connectionId, database, collection, draft.name, definition);
      } else {
        await mongoApiService.createSearchIndex(
          connectionId,
          database,
          collection,
          draft.name.trim(),
          draft.kind,
          definition,
        );
      }
      setDraft(null);
      setError(null);
      load();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to save the search index"));
    } finally {
      setSaving(false);
    }
  };

  const drop = async (name: string) => {
    const approved = await confirm({
      title: `Drop the search index ${name}?`,
      description: "Queries using it with $search or $vectorSearch stop working until another index takes its place.",
      confirmLabel: "Drop",
    });
    if (!approved) return;
    try {
      await mongoApiService.dropSearchIndex(connectionId, database, collection, name);
      load();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to drop the search index"));
    }
  };

  // A server without search indexes (anything but Atlas or a server with mongot) gets one quiet line.
  if (listing && !listing.available && !error) {
    return <p className="text-xs text-subtle">Search indexes: {listing.reason}</p>;
  }

  return (
    <section className="rounded-lg border bg-panel text-xs">
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <h3 className="flex-1 font-medium">Search indexes</h3>
        <Button variant="ghost" className="h-7 px-2 text-xs" disabled={loading} onClick={load}>
          {loading ? <LoaderCircle className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          Refresh
        </Button>
        {listing?.available && !locked && (
          <Button
            className="h-7 text-xs"
            onClick={() =>
              setDraft({
                name: listing.indexes.some((index) => index.name === "default") ? "" : "default",
                kind: "search",
                definition: TEMPLATES.search.definition,
                existing: false,
              })
            }
          >
            <Plus className="size-3.5" />
            New search index
          </Button>
        )}
      </header>

      {error && <p className="border-b px-3 py-2 break-words text-danger">{error}</p>}
      {listing && !listing.available && <p className="px-3 py-2 text-muted">{listing.reason}</p>}
      {listing?.available && listing.indexes.length === 0 && !draft && (
        <p className="px-3 py-2 text-muted">No search indexes: $search and $vectorSearch need one.</p>
      )}

      {listing?.available && listing.indexes.length > 0 && (
        <ul>
          {listing.indexes.map((index) => {
            const status = describeStatus(index.status, index.queryable);
            return (
              <li key={index.name} className="group flex items-start gap-3 border-b px-3 py-2 last:border-b-0">
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2">
                    <span className="font-mono font-medium">{index.name}</span>
                    <span className="text-muted">{TEMPLATES[index.kind as SearchKind]?.label ?? index.kind}</span>
                    <span className={cn("font-medium", TONES[status.tone])}>{status.text}</span>
                  </p>
                  {index.message && (
                    <p className="flex items-start gap-1 text-danger">
                      <CircleAlert className="mt-px size-3 shrink-0" />
                      {index.message}
                    </p>
                  )}
                  <pre className="mt-1 max-h-24 overflow-auto font-mono text-xs whitespace-pre-wrap text-muted">
                    {formatShell(index.definition)}
                  </pre>
                </div>
                {!locked && (
                  <span className="flex opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                    <IconButton
                      label={`Edit the definition of ${index.name}`}
                      onClick={() =>
                        setDraft({
                          name: index.name,
                          kind: index.kind as SearchKind,
                          definition: formatShell(index.definition),
                          existing: true,
                        })
                      }
                    >
                      <Pencil />
                    </IconButton>
                    <IconButton label={`Drop ${index.name}`} onClick={() => void drop(index.name)}>
                      <Trash2 />
                    </IconButton>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {draft && (
        <div className="space-y-2 border-t px-3 py-3">
          <div className="flex flex-wrap items-center gap-2">
            {draft.existing ? (
              <span className="font-mono font-medium">{draft.name}</span>
            ) : (
              <>
                <Input
                  aria-label="Index name"
                  value={draft.name}
                  placeholder="Name"
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  className="h-7 w-48 font-mono text-xs"
                />
                <div className="flex rounded-md border p-0.5" role="group" aria-label="Kind">
                  {(Object.keys(TEMPLATES) as SearchKind[]).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      aria-pressed={draft.kind === kind}
                      onClick={() => setDraft({ ...draft, kind, definition: TEMPLATES[kind].definition })}
                      className={cn(
                        "rounded px-2 py-0.5",
                        draft.kind === kind ? "bg-selected text-fg" : "text-muted hover:text-fg",
                      )}
                    >
                      {TEMPLATES[kind].label}
                    </button>
                  ))}
                </div>
              </>
            )}
            <span className="text-muted">{TEMPLATES[draft.kind].description}</span>
          </div>
          <Textarea
            aria-label="Definition"
            rows={6}
            spellCheck={false}
            value={draft.definition}
            onChange={(event) => setDraft({ ...draft, definition: event.target.value })}
            className="font-mono text-xs"
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" className="h-7 text-xs" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button variant="primary" className="h-7 text-xs" disabled={saving} onClick={() => void save()}>
              {saving && <LoaderCircle className="size-3.5 animate-spin" />}
              {draft.existing ? "Save the definition" : "Create"}
            </Button>
          </div>
        </div>
      )}
      {confirmDialog}
    </section>
  );
}
