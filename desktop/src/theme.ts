import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState } from "react";

/** Light or dark look; "system" follows the appearance of the operating system. */
export type ThemePreference = "system" | "light" | "dark";

const STORAGE_KEY = "aureosync.theme";
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

export function loadThemePreference(): ThemePreference {
  const stored = localStorage.getItem(STORAGE_KEY);
  return stored === "light" || stored === "dark" ? stored : "system";
}

function resolve(preference: ThemePreference): "light" | "dark" {
  if (preference !== "system") return preference;
  return darkQuery.matches ? "dark" : "light";
}

/**
 * Sets the page theme and the native window appearance, so the translucent window material
 * on macOS matches the page.
 */
export function applyTheme(preference: ThemePreference) {
  document.documentElement.dataset.theme = resolve(preference);
  if ("__TAURI_INTERNALS__" in window) {
    getCurrentWindow()
      .setTheme(preference === "system" ? null : preference)
      .catch(() => {});
  }
}

/** The theme preference, stored between launches and applied on change. */
export function useTheme(): [ThemePreference, (preference: ThemePreference) => void] {
  const [preference, setPreference] = useState(loadThemePreference);

  useEffect(() => {
    applyTheme(preference);
    if (preference !== "system") return;
    const onChange = () => applyTheme("system");
    darkQuery.addEventListener("change", onChange);
    return () => darkQuery.removeEventListener("change", onChange);
  }, [preference]);

  function choose(next: ThemePreference) {
    localStorage.setItem(STORAGE_KEY, next);
    setPreference(next);
  }

  return [preference, choose];
}
