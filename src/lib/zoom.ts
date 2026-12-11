import { getCurrentWebview } from "@tauri-apps/api/webview";
import { readStored, writeStored } from "./storage";

// The sizes the window's content can be shown at, as with a browser's zoom; 1 is the normal size.
export const ZOOM_LEVELS = [0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6];

const STORAGE_KEY = "taliaturi.zoom";

function storedZoom(): number {
  const stored = Number(readStored(STORAGE_KEY));
  return ZOOM_LEVELS.includes(stored) ? stored : 1;
}

let current = storedZoom();

function apply(factor: number) {
  try {
    getCurrentWebview()
      .setZoom(factor)
      .catch(() => {
        document.documentElement.style.zoom = String(factor);
      });
  } catch {
    // Outside the desktop application, the page itself is scaled.
    document.documentElement.style.zoom = String(factor);
  }
}

export function applyStoredZoom(): void {
  if (current !== 1) apply(current);
}

// The next size up (1) or down (-1), or back to the normal size (0); the size is remembered.
export function zoom(step: 1 | -1 | 0): number {
  const index = ZOOM_LEVELS.indexOf(current);
  const next = step === 0 ? 1 : ZOOM_LEVELS[Math.min(Math.max(index + step, 0), ZOOM_LEVELS.length - 1)];
  current = next;
  writeStored(STORAGE_KEY, String(next));
  apply(next);
  return next;
}

export const currentZoom = () => current;

// Shows everything at one of ZOOM_LEVELS, remembered.
export function setZoomLevel(factor: number): void {
  if (!ZOOM_LEVELS.includes(factor)) return;
  current = factor;
  writeStored(STORAGE_KEY, String(factor));
  apply(factor);
}
