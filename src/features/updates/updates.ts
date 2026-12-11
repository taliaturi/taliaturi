import { useSyncExternalStore } from "react";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { errorMessage } from "../../lib/format";
import { readStored, writeStored } from "../../lib/storage";

// Where finding and installing a newer version of Taliaturi stands.
export type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "current"; checkedAt: number }
  | { status: "available"; version: string; notes: string; date: string | null }
  | { status: "downloading"; version: string; received: number; total: number | null }
  | { status: "installing"; version: string }
  | { status: "failed"; message: string };

const SETTING_KEY = "taliaturi.checkUpdates";
// Long enough for the window to open and the user to start working first.
const STARTUP_DELAY = 5000;

const listeners = new Set<() => void>();
let state: UpdateState = { status: "idle" };
let found: Update | null = null;
let checkAtStartup = readStored(SETTING_KEY) !== "false";

function set(next: UpdateState) {
  state = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useUpdateState(): UpdateState {
  return useSyncExternalStore(subscribe, () => state);
}

export function useCheckAtStartup(): boolean {
  return useSyncExternalStore(subscribe, () => checkAtStartup);
}

export function setCheckAtStartup(next: boolean): void {
  checkAtStartup = next;
  writeStored(SETTING_KEY, String(next));
  listeners.forEach((listener) => listener());
}

// Asks the update server for a newer version. Quietly, a failure leaves things as they were:
// a check nobody asked for shouldn't complain about being offline.
export async function checkForUpdates({ quiet = false } = {}): Promise<void> {
  if (state.status === "checking" || state.status === "downloading" || state.status === "installing") return;
  const before = state;
  set({ status: "checking" });
  try {
    const update = await check({ timeout: 30000 });
    await found?.close().catch(() => undefined);
    found = update;
    set(
      update
        ? { status: "available", version: update.version, notes: update.body?.trim() ?? "", date: update.date ?? null }
        : { status: "current", checkedAt: Date.now() },
    );
  } catch (error) {
    set(
      quiet
        ? before
        : { status: "failed", message: `Couldn't check for updates: ${errorMessage(error, "unknown error")}` },
    );
  }
}

// Checks once, a little after startup, unless turned off in the settings.
let startupCheck: ReturnType<typeof setTimeout> | undefined;
export function checkSoonAfterStartup(): () => void {
  if (checkAtStartup) startupCheck ??= setTimeout(() => void checkForUpdates({ quiet: true }), STARTUP_DELAY);
  return () => {
    clearTimeout(startupCheck);
    startupCheck = undefined;
  };
}

// Downloads the update found, installs it and starts the new version. On Windows the installer
// closes the application itself.
export async function installUpdate(): Promise<void> {
  if (state.status !== "available" || !found) return;
  const { version } = state;
  let received = 0;
  let total: number | null = null;
  set({ status: "downloading", version, received, total });
  try {
    await found.downloadAndInstall((event) => {
      if (event.event === "Started") total = event.data.contentLength ?? null;
      else if (event.event === "Progress") received += event.data.chunkLength;
      set(
        event.event === "Finished"
          ? { status: "installing", version }
          : { status: "downloading", version, received, total },
      );
    });
    await relaunch();
  } catch (error) {
    set({ status: "failed", message: `Couldn't install version ${version}: ${errorMessage(error, "unknown error")}` });
  }
}

// For tests: back to how the application starts.
export function resetUpdates(): void {
  found = null;
  checkAtStartup = readStored(SETTING_KEY) !== "false";
  set({ status: "idle" });
}
