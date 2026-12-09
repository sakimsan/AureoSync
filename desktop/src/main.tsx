import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { applyTheme, loadThemePreference } from "./theme";

// macOS renders the window translucent (native vibrancy); other platforms get a solid background.
if (navigator.userAgent.includes("Mac")) {
  document.documentElement.classList.add("vibrancy");
}
// Before the first render, so the window never flashes in the wrong theme.
applyTheme(loadThemePreference());

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
