// Starts the interface with the backend replaced by the invented data of data.ts.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { handle } from "./data";

mockWindows("main");
mockIPC(
  (command, args) => {
    const result = handle(command, (args ?? {}) as Record<string, unknown>);
    // A command missing from data.ts answers null; the log says which, for take.mjs to show.
    if (result === undefined) console.log(`[ipc] not mocked: ${command}`);
    return result ?? null;
  },
  { shouldMockEvents: true },
);

// After the mocks, so that nothing reaches for the real backend first.
await import("../../src/main.tsx");
