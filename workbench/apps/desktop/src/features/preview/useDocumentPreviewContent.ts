// Boundary: owns preview byte loading and object URLs; layout and scroll remain with the view.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  decodeStableError,
  toAppFailure,
  type AppFailure,
} from "../../local-backend/app-failure";
import { readFileBytes } from "../../platform/document-preview";
import { recordFailure } from "../../platform/error-diagnostics";
import { workspaceFileActions } from "../../platform/workspace-files";
import { hasCataOfficeReadOnlyPreview } from "../../platform/document-preview";
import {
  type FilePreviewTarget,
  type PreviewKind,
  previewKindForName,
  fileExtension,
} from "./preview-format";

type PreviewState =
  | { status: "loading" }
  | { status: "error"; failure: AppFailure }
  | { status: "unsupported"; kind: PreviewKind }
  | {
      status: "image";
      generation: number;
      url: string;
      dimensions?: { width: number; height: number };
    }
  | { status: "markdown"; generation: number; text: string }
  | { status: "code"; generation: number; text: string }
  | { status: "text"; generation: number; text: string }
  | { status: "html"; url: string }
  | { status: "pdf"; bytes: Uint8Array; generation: number }
  | { status: "cata-office" };

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function viewBoxOnlySvgDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | undefined {
  const root = new DOMParser().parseFromString(
    new TextDecoder().decode(bytes),
    "image/svg+xml",
  ).documentElement;
  if (
    root.localName !== "svg" ||
    root.hasAttribute("width") ||
    root.hasAttribute("height")
  ) {
    return undefined;
  }
  const viewBox = root
    .getAttribute("viewBox")
    ?.trim()
    .split(/[\s,]+/u)
    .map(Number);
  if (
    viewBox?.length !== 4 ||
    !Number.isFinite(viewBox[2]) ||
    !Number.isFinite(viewBox[3]) ||
    viewBox[2] <= 0 ||
    viewBox[3] <= 0
  )
    return undefined;
  return { width: viewBox[2], height: viewBox[3] };
}

// Host absolute path -> file:// URL so a <webview> can load a local HTML site with its
// relative links intact (Windows backslashes -> forward slashes; spaces/CJK encoded).
function toFileUrl(hostPath: string): string {
  const normalized = hostPath.replace(/\\/g, "/");
  const withLeadingSlash = normalized.startsWith("/")
    ? normalized
    : `/${normalized}`;
  return `file://${encodeURI(withLeadingSlash)}`;
}

export function useDocumentPreviewContent({
  target,
  reloadKey,
  onLoadStart,
}: {
  target: FilePreviewTarget;
  reloadKey?: number;
  onLoadStart: (generation: number) => void;
}) {
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const contentGenerationRef = useRef(0);
  // Layout callbacks may change without invalidating the loaded resource.
  const onLoadStartRef = useRef(onLoadStart);
  onLoadStartRef.current = onLoadStart;
  // Artifact titles may omit an extension; the path remains the first format hint.
  const pathKind = previewKindForName(target.path);
  const kind =
    pathKind === "unsupported" ? previewKindForName(target.name) : pathKind;
  const isOfficeKind = kind === "docx" || kind === "presentation";
  // The editor host accepts only these actual path extensions, regardless of display title.
  const isCataOffice = [
    "docx",
    "xlsx",
    "pptx",
    "csv",
    "tsv",
    "xls",
    "xlsm",
  ].includes(fileExtension(target.path));
  const setFailure = useCallback((failure: AppFailure) => {
    setState({ status: "error", failure });
  }, []);
  const failRender = useCallback(
    (error: unknown, operation = "document-preview.render") => {
      recordFailure(operation, error);
      setState({
        status: "error",
        failure: previewRenderFailure(error, "document_preview_render_failed"),
      });
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    let imageUrl: string | null = null;
    const contentGeneration = ++contentGenerationRef.current;
    onLoadStartRef.current(contentGeneration);
    setState({ status: "loading" });

    if (kind === "unsupported" || (isOfficeKind && !isCataOffice)) {
      setState({ status: "unsupported", kind });
      return;
    }

    // HTML renders as a live page in a native <webview>: loading the file:// URL directly lets a
    // multi-file site's relative links (slides/…, img/…) resolve against the workspace directory.
    if (kind === "html" && !target.evidence) {
      setState({ status: "html", url: toFileUrl(target.path) });
      return;
    }

    if (isCataOffice) {
      if (
        (target.evidence ||
          ["tsv", "xls", "xlsm"].includes(fileExtension(target.path))) &&
        !hasCataOfficeReadOnlyPreview()
      ) {
        setState({
          status: "error",
          failure: previewRenderFailure(
            new Error("Office 只读预览需要重新启动开发版。"),
            "office_readonly_unavailable",
          ),
        });
        return;
      }
      setState({ status: "cata-office" });
      return;
    }

    void (async () => {
      const result =
        target.root && target.relativePath
          ? await workspaceFileActions.readBytes(
              target.root,
              target.relativePath,
            )
          : await readFileBytes(target.path);
      if (cancelled) return;
      if (result.status !== "ok") {
        setState({ status: "error", failure: nativeReadFailure(result) });
        return;
      }
      try {
        if (target.evidence) {
          const sourceBytes = base64ToBytes(result.base64);
          const digest = Array.from(
            new Uint8Array(
              await crypto.subtle.digest(
                "SHA-256",
                sourceBytes.buffer as ArrayBuffer,
              ),
            ),
          )
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("");
          if (cancelled) return;
          if (digest !== target.evidence.digest) {
            setState({
              status: "error",
              failure: previewRenderFailure(
                new Error("The source no longer matches its cited snapshot."),
                "source_snapshot_integrity_failed",
              ),
            });
            return;
          }
          // Evidence snapshots must never enter an editor that can overwrite them.
          if (isOfficeKind) {
            setState({ status: "unsupported", kind });
            return;
          }
        }
        if (kind === "image") {
          const mime =
            result.mimeType || target.mimeType || "application/octet-stream";
          const bytes = base64ToBytes(result.base64);
          const dimensions =
            mime === "image/svg+xml"
              ? viewBoxOnlySvgDimensions(bytes)
              : undefined;
          imageUrl = URL.createObjectURL(
            new Blob([bytes.buffer as ArrayBuffer], { type: mime }),
          );
          if (cancelled) {
            URL.revokeObjectURL(imageUrl);
            imageUrl = null;
            return;
          }
          setState({
            status: "image",
            generation: contentGeneration,
            url: imageUrl,
            dimensions,
          });
          return;
        }
        const bytes = base64ToBytes(result.base64);
        if (
          kind === "markdown" ||
          kind === "text" ||
          kind === "code" ||
          kind === "html"
        ) {
          const text = new TextDecoder("utf-8").decode(bytes);
          if (cancelled) return;
          setState({
            status: kind === "html" ? "code" : kind,
            generation: contentGeneration,
            text,
          });
          return;
        }
        if (kind === "pdf") {
          setState({ status: "pdf", bytes, generation: contentGeneration });
          return;
        }
      } catch (error) {
        recordFailure("document-preview.render", error);
        if (!cancelled) {
          setState({
            status: "error",
            failure: previewRenderFailure(
              error,
              "document_preview_render_failed",
            ),
          });
        }
      }
    })().catch((error) => {
      recordFailure("document-preview.read", error);
      if (!cancelled)
        setState({
          status: "error",
          failure: previewRenderFailure(error, "document_preview_read_failed"),
        });
    });

    return () => {
      cancelled = true;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [
    kind,
    reloadKey,
    target.evidence?.digest,
    target.mimeType,
    target.path,
    target.relativePath,
    target.root,
  ]);

  return { state, kind, contentGenerationRef, setFailure, failRender };
}

function readErrorMessage(code: string): string {
  if (code === "file_too_large")
    return "文件过大，无法内联预览，请用默认程序打开。";
  return "无法读取文件内容。";
}

function nativeReadFailure(result: {
  code: string;
  message?: string;
  diagnostic?: {
    source: "electron" | "native";
    rawCode?: string;
    rawMessage?: string;
    rawAction?: string;
  };
}): AppFailure {
  return decodeStableError({
    code: result.code,
    message: result.message ?? readErrorMessage(result.code),
    action: result.code === "file_too_large" ? "请用默认程序打开。" : null,
    retryable: result.code !== "file_too_large",
    diagnostic: result.diagnostic,
  });
}

function previewRenderFailure(error: unknown, code: string): AppFailure {
  return toAppFailure(error, {
    status: null,
    code,
    message: "预览渲染失败。",
    action: "请重试，或用默认程序打开该文件。",
    retryable: true,
    diagnostic: null,
  });
}
