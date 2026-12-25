import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { preloadRoute } from "./lib/preload";
import "./styles.css";

// Start the route chunk before /api/me resolves.
preloadRoute(window.location.pathname);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
