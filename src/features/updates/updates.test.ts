import { beforeEach, describe, expect, it, vi } from "vitest";

const plugin = vi.hoisted(() => ({ check: vi.fn(), relaunch: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: plugin.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: plugin.relaunch }));

import type { DownloadEvent } from "@tauri-apps/plugin-updater";
import { checkForUpdates, installUpdate, resetUpdates, useUpdateState, type UpdateState } from "./updates";

// The state as the application sees it, read through the store's own hook outside React.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => UpdateState) => read(),
}));
const read = () => useUpdateState();

function newer(download: (onEvent: (event: DownloadEvent) => void) => Promise<void> = async () => undefined) {
  return {
    version: "0.2.0",
    date: "2026-11-02 10:00:00.0 +00:00:00",
    body: "  Faster tables.\n",
    close: vi.fn(async () => undefined),
    downloadAndInstall: vi.fn(download),
  };
}

beforeEach(() => {
  plugin.check.mockReset();
  plugin.relaunch.mockReset();
  resetUpdates();
});

describe("checking for updates", () => {
  it("finds a newer version with what changed", async () => {
    plugin.check.mockResolvedValue(newer());
    await checkForUpdates();
    expect(read()).toEqual({
      status: "available",
      version: "0.2.0",
      notes: "Faster tables.",
      date: "2026-11-02 10:00:00.0 +00:00:00",
    });
  });

  it("says this is the latest version when there is none", async () => {
    plugin.check.mockResolvedValue(null);
    await checkForUpdates();
    expect(read().status).toBe("current");
  });

  it("explains a failure asked for, and says nothing about one at startup", async () => {
    plugin.check.mockRejectedValue(new Error("offline"));
    await checkForUpdates({ quiet: true });
    expect(read()).toEqual({ status: "idle" });

    await checkForUpdates();
    expect(read()).toEqual({ status: "failed", message: "Couldn't check for updates: offline" });
  });
});

describe("installing an update", () => {
  it("follows the download, installs and restarts", async () => {
    const seen: UpdateState[] = [];
    const update = newer(async (onEvent) => {
      onEvent({ event: "Started", data: { contentLength: 1000 } });
      onEvent({ event: "Progress", data: { chunkLength: 400 } });
      seen.push(read());
      onEvent({ event: "Finished" });
      seen.push(read());
    });
    plugin.check.mockResolvedValue(update);
    await checkForUpdates();
    await installUpdate();

    expect(seen).toEqual([
      { status: "downloading", version: "0.2.0", received: 400, total: 1000 },
      { status: "installing", version: "0.2.0" },
    ]);
    expect(plugin.relaunch).toHaveBeenCalledOnce();
  });

  it("says why an installation failed", async () => {
    plugin.check.mockResolvedValue(
      newer(async () => {
        throw new Error("signature mismatch");
      }),
    );
    await checkForUpdates();
    await installUpdate();
    expect(read()).toEqual({ status: "failed", message: "Couldn't install version 0.2.0: signature mismatch" });
    expect(plugin.relaunch).not.toHaveBeenCalled();
  });

  it("does nothing when no newer version was found", async () => {
    await installUpdate();
    expect(read()).toEqual({ status: "idle" });
  });
});
