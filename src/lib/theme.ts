import { useCallback, useState } from "react";
import { readStored, writeStored } from "./storage";

export type Theme = "dark" | "light";

const STORAGE_KEY = "theme";

function storedTheme(): Theme {
  return readStored(STORAGE_KEY) === "light" ? "light" : "dark";
}

export function applyStoredTheme(): void {
  document.documentElement.dataset.theme = storedTheme();
}

export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(storedTheme);

  const toggle = useCallback(() => {
    setTheme((current) => {
      const next: Theme = current === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      writeStored(STORAGE_KEY, next);
      return next;
    });
  }, []);

  return [theme, toggle];
}
