import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./app/App";
import { AppErrorBoundary } from "./app/AppErrorBoundary";
import { installGlobalErrorDiagnostics, recordFailure } from "./platform/error-diagnostics";
import { installRendererLongTaskObserver } from "./platform/renderer-long-task-observer";
import { ErrorNoticeFailureRecorderProvider } from "./ui/patterns/error-notice/ErrorNotice";
import "./styles/tokens.css";
import "./styles/base.css";
import "./ui/overlay/overlay.css";
import "./styles/catalyst-skin.css";
import "katex/dist/katex.min.css";

installGlobalErrorDiagnostics();
const stopLongTaskObserver = installRendererLongTaskObserver();
window.addEventListener("pagehide", stopLongTaskObserver, { once: true });

const root = document.getElementById("root");
const desktopPlatform = window.catalystDesktop?.platform;

if (desktopPlatform) {
  document.documentElement.dataset.desktopPlatform = desktopPlatform;
}

if (!root) {
  throw new Error("Cata desktop root is unavailable.");
}

createRoot(root).render(
  <StrictMode>
    <ErrorNoticeFailureRecorderProvider value={recordFailure}>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </ErrorNoticeFailureRecorderProvider>
  </StrictMode>,
);
