import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";

// macOS renders the window translucent (native vibrancy); other platforms get a solid background.
if (navigator.userAgent.includes("Mac")) {
  document.documentElement.classList.add("vibrancy");
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
