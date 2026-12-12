// Boundary: isolated hidden renderer for one whole-document DOCX QA overview.

import { renderAsync } from "docx-preview";

import {
  DOCX_PREVIEW_OPTIONS,
  DOCX_PREVIEW_RENDERER_ID,
} from "./features/preview/docx-preview-contract";
import { measureRenderedPages, waitForRenderedImages } from "./docx-render-helpers";
import "./features/preview/docx-preview-page.css";

type ContactSheetGeometry = {
  columns: number;
  height: number;
  rows: number;
  scale: number;
  width: number;
};

declare global {
  interface Window {
    __CATALYST_DOCX_LAYOUT__: (geometry: ContactSheetGeometry) => Promise<{ height: number; width: number }>;
    __CATALYST_DOCX_RENDER__: (base64: string) => Promise<{
      pageCount: number;
      pageHeight: number;
      pageWidth: number;
      pages: Array<{ height: number; width: number }>;
      rendererId: string;
      rendererVersion: string;
    }>;
  }
}

const root = document.querySelector<HTMLElement>("#docx-render-root");
if (!root) throw new Error("DOCX render root is unavailable.");

const baseStyle = document.createElement("style");
baseStyle.textContent = `
  :root { color-scheme: light; background: #e5e7eb; }
  html, body { margin: 0; min-width: 1px; min-height: 1px; background: #e5e7eb; }
  body { padding: 24px; overflow: visible; }
  #docx-render-root {
    display: grid;
    grid-template-columns: repeat(var(--docx-columns, 1), max-content);
    gap: 16px;
    width: max-content;
    align-items: start;
  }
  #docx-render-root > .docx-preview {
    zoom: var(--docx-scale, 1);
    margin: 0;
  }
`;
document.head.append(baseStyle);

window.__CATALYST_DOCX_RENDER__ = async (base64) => {
  root.replaceChildren();
  root.style.removeProperty("--docx-columns");
  root.style.removeProperty("--docx-scale");
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  await renderAsync(bytes, root, root, DOCX_PREVIEW_OPTIONS);
  await document.fonts?.ready;
  await waitForRenderedImages(root);
  const pages = Array.from(root.querySelectorAll<HTMLElement>(`:scope > .${DOCX_PREVIEW_OPTIONS.className}`));
  return {
    ...measureRenderedPages(pages),
    rendererId: DOCX_PREVIEW_RENDERER_ID,
    rendererVersion: DOCX_PREVIEW_RENDERER_ID.split("/")[1] ?? "unknown",
  };
};

window.__CATALYST_DOCX_LAYOUT__ = async (geometry) => {
  root.style.setProperty("--docx-columns", String(geometry.columns));
  root.style.setProperty("--docx-scale", String(geometry.scale));
  await document.fonts?.ready;
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  return {
    height: Math.ceil(document.documentElement.scrollHeight),
    width: Math.ceil(document.documentElement.scrollWidth),
  };
};
