import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";

// Long jobs (exports, imports, copies, clones, syncs) run in a window of their own. Closing that window while
// the job runs only hides it: the job goes on, the status bar follows it, and the window comes back from there,
// with the job's progress or its result.

// What a running job says about itself.
export interface JobProgress {
  // "Export of shop"
  title: string;
  // "Collection 2 of 5: orders"
  detail: string;
  // From 0 to 1, or null when it can't be told.
  share: number | null;
}

export interface HostedDialog {
  id: number;
  visible: boolean;
  // The job running in it, if any.
  job: JobProgress | null;
  // What ran in it while it was hidden, once that ended: its window shows how it went.
  finished: string | null;
}

interface Entry extends HostedDialog {
  render: (close: () => void) => ReactNode;
}

const listeners = new Set<() => void>();
let entries: Entry[] = [];
let nextId = 1;

function update(id: number, change: (entry: Entry) => Entry) {
  entries = entries.map((entry) => (entry.id === id ? change(entry) : entry));
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Opens a window that can outlive what opened it: a tab closed, or another window opened, leaves it be.
export function openDialog(render: (close: () => void) => ReactNode): void {
  entries = [...entries, { id: nextId++, render, visible: true, job: null, finished: null }];
  listeners.forEach((listener) => listener());
}

export function closeDialog(id: number): void {
  entries = entries.filter((entry) => entry.id !== id);
  listeners.forEach((listener) => listener());
}

export function showDialog(id: number): void {
  update(id, (entry) => ({ ...entry, visible: true, finished: null }));
}

// The windows with a job running, or one that ended out of sight.
export function useJobs(): HostedDialog[] {
  const all = useSyncExternalStore(subscribe, () => entries);
  return useMemo(() => all.filter((entry) => entry.job || entry.finished), [all]);
}

interface Host {
  visible: boolean;
  busy: boolean;
  hide: () => void;
}

const HostContext = createContext<{ id: number; host: Host } | null>(null);

// The hosted window a dialog is in, if it is in one.
export function useDialogHost(): Host | null {
  return useContext(HostContext)?.host ?? null;
}

// Declares the job running in the window, while `job` isn't null.
export function useJob(job: JobProgress | null): void {
  const id = useContext(HostContext)?.id;
  const { title = "", detail = "", share = null } = job ?? {};
  const running = job !== null;

  useEffect(() => {
    if (id === undefined) return;
    if (running) {
      update(id, (entry) => ({ ...entry, job: { title, detail, share }, finished: null }));
    } else {
      // A job that ends out of sight is kept, so that its result can be looked at.
      update(id, (entry) =>
        entry.job ? { ...entry, job: null, finished: entry.visible ? null : entry.job.title } : entry,
      );
    }
  }, [id, running, title, detail, share]);
}

export function DialogHost() {
  const all = useSyncExternalStore(subscribe, () => entries);
  return (
    <>
      {all.map((entry) => (
        <HostContext.Provider
          key={entry.id}
          value={{
            id: entry.id,
            host: {
              visible: entry.visible,
              busy: entry.job !== null,
              hide: () => update(entry.id, (current) => ({ ...current, visible: false })),
            },
          }}
        >
          {entry.render(() => closeDialog(entry.id))}
        </HostContext.Provider>
      ))}
    </>
  );
}
