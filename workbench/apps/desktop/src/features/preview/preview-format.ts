// Boundary: Workbench Renderer preview format detection; pure filename→kind derivation with no host access.

import type { FileRootDescriptor } from "../../local-backend/contracts";
import {
  calculationPreviewTicketFromLink,
  type CalculationPreviewTicket,
} from "../evidence/calculation-preview-ticket";
import {
  isTableEvidenceAnchor,
  type TableEvidenceAnchor,
} from "../evidence/table-evidence";

export type PreviewKind =
  | "pdf"
  | "docx"
  | "spreadsheet"
  | "image"
  | "markdown"
  | "code"
  | "text"
  | "presentation"
  | "html"
  | "unsupported";

/** A file the Renderer can preview or act on. `path` is the host-absolute path (artifact materializedPath). */
export interface FilePreviewTarget {
  /** Explicit citation navigation, including clicking the same location again. */
  locationRevision?: number;
  calculation?: CalculationPreviewTicket;
  evidence?: {
    sourcePath?: string;
    title: string;
    digest: string;
    quote?: string;
    page?: number;
    table?: TableEvidenceAnchor;
  };
  path: string;
  name: string;
  mimeType?: string;
  rootKey?: string;
  root?: FileRootDescriptor;
  relativePath?: string;
}

export function previewTargetFromPathLink(link: string): FilePreviewTarget {
  const calculation = calculationPreviewTicketFromLink(link);
  if (calculation)
    return {
      path: calculation.path,
      name: `计算依据 · ${calculation.ticket.reference.title}`,
      calculation: calculation.ticket,
    };
  const marker = "#cata-evidence=";
  const offset = link.lastIndexOf(marker);
  if (offset >= 0) {
    try {
      const evidence = JSON.parse(
        decodeURIComponent(link.slice(offset + marker.length)),
      );
      if (
        (evidence.sourcePath === undefined || (typeof evidence.sourcePath === "string" && evidence.sourcePath.length > 0 && evidence.sourcePath.length <= 4096)) &&
        typeof evidence.title === "string" &&
        evidence.title.length <= 200 &&
        /^[a-f0-9]{64}$/.test(evidence.digest) &&
        (evidence.quote === undefined ||
          (typeof evidence.quote === "string" &&
            evidence.quote.length <= 2000)) &&
        (evidence.page === undefined ||
          (Number.isInteger(evidence.page) &&
            evidence.page >= 1 &&
            evidence.page <= 100000)) &&
        (evidence.table === undefined ||
          isTableEvidenceAnchor(evidence.table)) &&
        !(evidence.page !== undefined && evidence.table !== undefined)
      ) {
        const path = link.slice(0, offset);
        return { path, name: fileNameFromPath(path), evidence };
      }
    } catch {
      /* malformed references remain ordinary file links */
    }
  }
  return { path: link, name: fileNameFromPath(link) };
}

const EXTENSION_KINDS: Record<string, PreviewKind> = {
  pdf: "pdf",
  docx: "docx",
  xlsx: "spreadsheet",
  xlsm: "spreadsheet",
  xls: "spreadsheet",
  csv: "spreadsheet",
  tsv: "spreadsheet",
  pptx: "presentation",
  ppt: "presentation",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  bmp: "image",
  svg: "image",
  txt: "text",
  // Markdown is a deliverable format here, not source: the agent hands the user a finished
  // document, so it renders as one instead of showing its own syntax.
  md: "markdown",
  markdown: "markdown",
  json: "code",
  jsonl: "code",
  yaml: "code",
  yml: "code",
  xml: "code",
  html: "html",
  htm: "html",
  css: "code",
  js: "code",
  jsx: "code",
  ts: "code",
  tsx: "code",
  py: "code",
  c: "code",
  cc: "code",
  cpp: "code",
  cs: "code",
  go: "code",
  h: "code",
  hpp: "code",
  java: "code",
  php: "code",
  rb: "code",
  rs: "code",
  sh: "code",
  bash: "code",
  ps1: "code",
  sql: "code",
  toml: "code",
  ini: "code",
  log: "text",
};

import { fileExtension } from "../common/file-name";

export { fileExtension };

/** Display name for a local preview path. */
export function fileNameFromPath(path: string): string {
  const segments = path.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? path;
}

export function previewTargetKey(target: FilePreviewTarget): string {
  if (target.calculation)
    return `calculation\0${target.calculation.threadId}\0${JSON.stringify(target.calculation.reference)}`;
  if (target.evidence?.sourcePath) return `source\0${normalizePreviewPath(target.evidence.sourcePath)}`;
  if (target.rootKey && target.relativePath) {
    return `${target.rootKey}\0${normalizeRelativePreviewPath(target.relativePath)}`;
  }
  return `path\0${normalizePreviewPath(target.path)}`;
}

export function normalizePreviewPath(path: string): string {
  let normalized = String(path || "")
    .trim()
    .replaceAll("\\", "/");
  if (normalized.toLowerCase().startsWith("//?/unc/")) {
    normalized = `//${normalized.slice(8)}`;
  } else if (normalized.startsWith("//?/")) {
    normalized = normalized.slice(4);
  }
  const unc = normalized.startsWith("//");
  const body = normalized.slice(unc ? 2 : 0).replace(/\/{2,}/g, "/");
  normalized = `${unc ? "//" : ""}${body}`;
  if (unc || /^[a-z]:\//i.test(normalized)) {
    normalized = normalized.toLowerCase();
  }
  const root = normalized === "/" || /^[a-z]:\/$/i.test(normalized);
  return root ? normalized : normalized.replace(/\/+$/, "");
}

function normalizeRelativePreviewPath(path: string): string {
  return String(path || "")
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .replace(/\/{2,}/g, "/");
}

export function previewKindForName(name: string): PreviewKind {
  return EXTENSION_KINDS[fileExtension(name)] ?? "unsupported";
}

/**
 * True when the format renders inside the app; false formats fall back to "open with default app".
 * Office documents render through the Workbench-managed Cata Office editor surface. HTML artifacts
 * remain local file previews; unsupported formats may still be opened with the system application.
 */
export function isInlinePreviewable(kind: PreviewKind): boolean {
  return kind !== "unsupported";
}
