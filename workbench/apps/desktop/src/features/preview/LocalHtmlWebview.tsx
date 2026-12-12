// Boundary: Workbench Renderer — embeds a local file:// HTML artifact in a hardened Electron guest.

import { createElement, useEffect, useRef } from "react";

import type { AppFailure } from "../../local-backend/app-failure";
import { recordBestEffortFailure, recordStructuredFailure } from "../../platform/error-diagnostics";
import { sanitizeDiagnosticText } from "../../platform/safe-diagnostic-text";

const ERR_ABORTED = -3;

export function LocalHtmlWebview({
  active = true,
  url,
  reloadKey,
  onFail,
}: {
  active?: boolean;
  url: string;
  reloadKey?: number;
  onFail?: (failure: AppFailure) => void;
}) {
  const ref = useRef<LocalHtmlWebviewElement | null>(null);
  const readyUrlRef = useRef<string | null>(null);
  const onFailRef = useRef(onFail);
  const firstReload = useRef(true);
  onFailRef.current = onFail;

  useEffect(() => {
    if (firstReload.current) {
      firstReload.current = false;
      return;
    }
    if (readyUrlRef.current !== url) return;
    try {
      readyUrlRef.current = null;
      ref.current?.reload?.();
    } catch (error) {
      recordBestEffortFailure("preview.localHtml.reload", error);
    }
  }, [reloadKey, url]);

  useEffect(() => {
    if (!active) return;
    const element = ref.current;
    if (!element) return;
    const onDomReady = () => {
      readyUrlRef.current = url;
    };
    const onFailLoad = (event: Event) => {
      const details = event as unknown as {
        errorCode?: number;
        errorDescription?: string;
        isMainFrame?: boolean;
        validatedURL?: string;
      };
      if (details.isMainFrame === false || details.errorCode === ERR_ABORTED) return;
      const failure = webviewLoadFailure(url, details);
      recordStructuredFailure("preview.localHtml.load", failure);
      onFailRef.current?.(failure);
    };
    element.addEventListener("dom-ready", onDomReady);
    element.addEventListener("did-fail-load", onFailLoad as EventListener);
    return () => {
      if (readyUrlRef.current === url) readyUrlRef.current = null;
      element.removeEventListener("dom-ready", onDomReady);
      element.removeEventListener("did-fail-load", onFailLoad as EventListener);
    };
  }, [active, url]);

  // A kept-mounted preview tab must not keep arbitrary page scripts running.
  // Removing the guest releases its renderer; reactivation loads the same URL.
  return active
    ? createElement("webview", {
        ref,
        src: url,
        partition: "persist:local-html-preview",
        className: "document-preview-webview-tag",
      })
    : null;
}

type LocalHtmlWebviewElement = HTMLElement & { reload?: () => void };

function webviewLoadFailure(
  configuredUrl: string,
  event: { errorCode?: number; errorDescription?: string; validatedURL?: string },
): AppFailure {
  return {
    status: null,
    code: "webview_load_failed",
    message: "The embedded HTML preview could not be loaded.",
    action: "Reload the preview or open the file with its default application.",
    retryable: true,
    diagnostic: {
      source: "electron",
      rawCode: Number.isFinite(event.errorCode) ? String(event.errorCode) : null,
      rawMessage: sanitizeDiagnosticText(event.errorDescription, {
        authorizedUrlOrigins: [configuredUrl],
      }) ?? "Electron did not provide a load failure reason.",
      rawAction: validatedFileUrl(configuredUrl, event.validatedURL),
    },
  };
}

function validatedFileUrl(configuredUrl: string, candidate: unknown): string | null {
  if (typeof candidate !== "string" || !candidate) return null;
  try {
    const configured = new URL(configuredUrl);
    const validated = new URL(candidate);
    if (
      configured.protocol !== "file:"
      || validated.protocol !== "file:"
      || validated.host !== configured.host
      || validated.pathname !== configured.pathname
    ) return null;
    validated.search = "";
    validated.hash = "";
    return `Validated URL: ${validated.toString()}`;
  } catch {
    return null;
  }
}
