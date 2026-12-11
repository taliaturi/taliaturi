import { open, save } from "@tauri-apps/plugin-dialog";
import { Download, LoaderCircle, Pencil, RefreshCw, Search, Trash2, Upload } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button, IconButton } from "../../components/ui/button";
import { useConfirm } from "../../components/ui/confirm";
import { Dialog } from "../../components/ui/dialog";
import { Input } from "../../components/ui/field";
import { errorMessage, formatBytes, LOCALE } from "../../lib/format";
import { mongoApiService, type FilePage, type StoredFile } from "../../services/mongoApiService";

const PAGE = 100;
const DEFAULT_BUCKET = "fs";

interface GridFsDialogProps {
  connectionId: string;
  database: string;
  locked: boolean;
  production: boolean;
  onClose: () => void;
}

const when = (at: number | null) =>
  at === null
    ? "–"
    : new Date(at).toLocaleString(LOCALE, {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });

// The files a database keeps in GridFS: listed by bucket, uploaded from the disk, saved to it, renamed and deleted.
export function GridFsDialog({ connectionId, database, locked, production, onClose }: GridFsDialogProps) {
  const [confirm, confirmDialog] = useConfirm();
  const [buckets, setBuckets] = useState<string[] | null>(null);
  const [bucket, setBucket] = useState(DEFAULT_BUCKET);
  const [search, setSearch] = useState("");
  const [skip, setSkip] = useState(0);
  const [page, setPage] = useState<FilePage | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);

  useEffect(() => {
    mongoApiService
      .listGridFsBuckets(connectionId, database)
      .then((names) => {
        setBuckets(names);
        if (names.length > 0 && !names.includes(DEFAULT_BUCKET)) setBucket(names[0]);
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to list the buckets")));
  }, [connectionId, database]);

  const load = useCallback(() => {
    setLoading(true);
    mongoApiService
      .listGridFsFiles(connectionId, database, bucket, search, skip, PAGE)
      .then((next) => {
        setPage(next);
        setError(null);
      })
      .catch((cause) => setError(errorMessage(cause, "Failed to list the files")))
      .finally(() => setLoading(false));
  }, [connectionId, database, bucket, search, skip]);

  // Typing waits a moment before asking the server.
  useEffect(() => {
    const timer = window.setTimeout(load, 250);
    return () => window.clearTimeout(timer);
  }, [load]);

  const idOf = (file: StoredFile) => JSON.stringify(file.id);

  const upload = async () => {
    const chosen = await open({ title: `Files to store in ${bucket}`, multiple: true, directory: false }).catch(
      () => null,
    );
    const paths = Array.isArray(chosen) ? chosen : chosen ? [chosen] : [];
    if (paths.length === 0) return;
    if (
      production &&
      !(await confirm({
        title: "Store files on production?",
        description: `${paths.length === 1 ? "One file goes" : `${paths.length} files go`} into ${database}.${bucket}.`,
        confirmLabel: "Store",
      }))
    ) {
      return;
    }

    setError(null);
    let stored = 0;
    for (const [index, path] of paths.entries()) {
      setBusy(`Storing ${index + 1} of ${paths.length}…`);
      try {
        await mongoApiService.uploadGridFsFile(connectionId, database, bucket, path, null);
        stored += 1;
      } catch (cause) {
        setError(errorMessage(cause, `Failed to store ${path}`));
        break;
      }
    }
    setBusy(null);
    setNotice(`${stored === 1 ? "One file" : `${stored} files`} stored in ${bucket}.`);
    if (!buckets?.includes(bucket)) setBuckets([...(buckets ?? []), bucket].sort());
    setSkip(0);
    load();
  };

  const download = async (file: StoredFile) => {
    const path = await save({ title: "Save the file", defaultPath: file.filename ?? "file" }).catch(() => null);
    if (!path) return;
    setBusy(`Saving ${file.filename ?? "the file"}…`);
    try {
      const bytes = await mongoApiService.downloadGridFsFile(connectionId, database, bucket, idOf(file), path);
      setNotice(`Saved ${formatBytes(bytes)} to ${path}.`);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause, "Failed to save the file"));
    } finally {
      setBusy(null);
    }
  };

  const rename = async () => {
    if (!renaming) return;
    try {
      await mongoApiService.renameGridFsFile(connectionId, database, bucket, renaming.id, renaming.name);
      setRenaming(null);
      load();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to rename the file"));
    }
  };

  const remove = async (file: StoredFile) => {
    const approved = await confirm({
      title: `Delete ${file.filename ?? "this file"}?`,
      description: `The file and its ${formatBytes(file.length)} of data are removed from ${bucket}. This can't be undone.`,
      confirmLabel: "Delete",
    });
    if (!approved) return;
    try {
      await mongoApiService.deleteGridFsFile(connectionId, database, bucket, idOf(file));
      load();
    } catch (cause) {
      setError(errorMessage(cause, "Failed to delete the file"));
    }
  };

  const total = page?.total ?? 0;

  return (
    <Dialog
      open
      onClose={onClose}
      wide="full"
      title={`Files of ${database}`}
      description="Files kept with GridFS: each bucket is a pair of collections, <bucket>.files and <bucket>.chunks."
    >
      <div className="flex flex-wrap items-center gap-2 border-b px-5 py-2 text-xs">
        <label className="flex items-center gap-1.5 text-muted">
          Bucket
          <Input
            aria-label="Bucket"
            list="gridfs-buckets"
            value={bucket}
            onChange={(event) => {
              setBucket(event.target.value.trim() || DEFAULT_BUCKET);
              setSkip(0);
            }}
            className="h-7 w-36 font-mono text-xs"
          />
          <datalist id="gridfs-buckets">
            {(buckets ?? []).map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-subtle" />
          <Input
            aria-label="Search by name"
            placeholder="Search by name…"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setSkip(0);
            }}
            className="h-7 pl-7 text-xs"
          />
        </div>
        <Button variant="ghost" className="h-7 px-2 text-xs" disabled={loading} onClick={load}>
          {loading ? <LoaderCircle className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          Refresh
        </Button>
        <Button
          variant="primary"
          className="h-7 text-xs"
          disabled={locked || busy !== null}
          title={locked ? "Writes are locked on this production connection" : undefined}
          onClick={() => void upload()}
        >
          <Upload className="size-3.5" />
          Upload…
        </Button>
      </div>

      {(error || busy || notice) && (
        <p className={`border-b px-5 py-1.5 text-xs break-words ${error ? "text-danger" : "text-muted"}`} role="status">
          {error ?? busy ?? notice}
        </p>
      )}

      <div data-fill className="h-[55vh] overflow-auto text-xs">
        {page && page.files.length === 0 && (
          <p className="p-4 text-muted">
            {search
              ? "No file's name matches."
              : buckets && !buckets.includes(bucket)
                ? `There is no bucket named ${bucket} yet: uploading a file creates it.`
                : "The bucket holds no files."}
          </p>
        )}
        {page && page.files.length > 0 && (
          <table className="w-full">
            <thead className="sticky top-0 bg-elevated text-left text-muted">
              <tr>
                <th className="border-b px-5 py-1.5 font-normal">Name</th>
                <th className="border-b px-2 py-1.5 text-right font-normal">Size</th>
                <th className="border-b px-2 py-1.5 font-normal">Uploaded</th>
                <th className="border-b px-2 py-1.5 font-normal">Metadata</th>
                <th className="border-b px-5 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {page.files.map((file) => {
                const id = idOf(file);
                return (
                  <tr key={id} className="group border-b hover:bg-hover">
                    <td className="max-w-80 px-5 py-1">
                      {renaming?.id === id ? (
                        <Input
                          aria-label="New name"
                          autoFocus
                          value={renaming.name}
                          onChange={(event) => setRenaming({ id, name: event.target.value })}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") void rename();
                            if (event.key === "Escape") setRenaming(null);
                          }}
                          onBlur={() => setRenaming(null)}
                          className="h-6 text-xs"
                        />
                      ) : (
                        <span className="block truncate" title={file.filename ?? undefined}>
                          {file.filename ?? <span className="text-subtle">No name</span>}
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-1 text-right tabular-nums">{formatBytes(file.length)}</td>
                    <td className="px-2 py-1 whitespace-nowrap text-muted">{when(file.uploaded)}</td>
                    <td className="max-w-64 truncate px-2 py-1 font-mono text-muted" title={file.metadata ?? undefined}>
                      {file.metadata ?? ""}
                    </td>
                    <td className="px-5 py-1">
                      <span className="flex justify-end opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                        <IconButton
                          label={`Save ${file.filename ?? "the file"} to the disk`}
                          onClick={() => void download(file)}
                        >
                          <Download />
                        </IconButton>
                        {!locked && (
                          <>
                            <IconButton label="Rename" onClick={() => setRenaming({ id, name: file.filename ?? "" })}>
                              <Pencil />
                            </IconButton>
                            <IconButton
                              label={`Delete ${file.filename ?? "the file"}`}
                              onClick={() => void remove(file)}
                            >
                              <Trash2 />
                            </IconButton>
                          </>
                        )}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="flex items-center justify-between border-t px-5 py-2 text-xs text-muted">
        <span>
          {total === 1
            ? "1 file"
            : total > 0
              ? `${(skip + 1).toLocaleString(LOCALE)}–${Math.min(skip + PAGE, total).toLocaleString(LOCALE)} of ${total.toLocaleString(LOCALE)} files`
              : ""}
        </span>
        <span className="flex gap-1">
          <Button
            variant="ghost"
            className="h-7 text-xs"
            disabled={skip === 0}
            onClick={() => setSkip(Math.max(skip - PAGE, 0))}
          >
            Previous
          </Button>
          <Button
            variant="ghost"
            className="h-7 text-xs"
            disabled={skip + PAGE >= total}
            onClick={() => setSkip(skip + PAGE)}
          >
            Next
          </Button>
        </span>
      </div>
      {confirmDialog}
    </Dialog>
  );
}
