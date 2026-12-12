// Boundary: validates explicit model-provided evidence; never resolves local paths.

import {
  isTableEvidenceAnchor,
  type TableEvidenceAnchor,
} from "./table-evidence";

import {
  parseEvidenceCalculation,
  type EvidenceCalculation,
} from "./calculation-evidence";

export interface EvidenceReference {
  calculation?: EvidenceCalculation;
  version: 1;
  title: string;
  quote?: string;
  period?: string;
  unit?: string;
  currency?: string;
  source:
    | {
        type: "artifact";
        path: string;
        digest: string;
        page?: number;
        table?: TableEvidenceAnchor;
      }
    | { type: "web"; url: string; locator?: string };
}
export function parseEvidenceReference(code: string): EvidenceReference | null {
  // Runtime budgets the UTF-8 bytes of the fence kind, newline and JSON.
  if (new TextEncoder().encode(`cata-evidence\n${code}`).byteLength > 16_384)
    return null;
  try {
    const value = JSON.parse(code),
      source = value?.source;
    if (
      value.version !== 1 ||
      typeof value.title !== "string" ||
      value.title.length > 200 ||
      !source ||
      typeof source !== "object"
    )
      return null;
    for (const key of ["quote", "period", "unit", "currency"])
      if (
        value[key] !== undefined &&
        (typeof value[key] !== "string" || value[key].length > 2000)
      )
        return null;
    if (source.type === "web") {
      const url = new URL(source.url);
      if (
        !["https:", "http:"].includes(url.protocol) ||
        url.username ||
        url.password
      )
        return null;
    } else if (source.type === "artifact") {
      if (
        typeof source.path !== "string" ||
        source.path.length > 512 ||
        source.path.includes("\\") ||
        source.path
          .split("/")
          .some((part: string) => !part || part === "." || part === "..") ||
        /^[a-z]+:/i.test(source.path) ||
        !/^[a-f0-9]{64}$/.test(source.digest) ||
        (source.page !== undefined &&
          (!Number.isInteger(source.page) ||
            source.page < 1 ||
            source.page > 100000)) ||
        (source.table !== undefined && !isTableEvidenceAnchor(source.table)) ||
        (source.page !== undefined && source.table !== undefined)
      )
        return null;
    } else return null;
    if (
      value.calculation !== undefined &&
      (source.type !== "artifact" ||
        !parseEvidenceCalculation(value.calculation))
    )
      return null;
    return value;
  } catch {
    return null;
  }
}

export function parseEvidenceHref(
  href: string | undefined,
): EvidenceReference | null {
  // Same encoded destination limit as Runtime completed_output_capture.
  if (!href?.startsWith("cata-evidence:") || href.length > 16_384) return null;
  try {
    return parseEvidenceReference(
      decodeURIComponent(href.slice("cata-evidence:".length)),
    );
  } catch {
    return null;
  }
}
