import { describe, expect, it } from "vitest";

import {
  DOCX_PREVIEW_CLASS_NAME,
  DOCX_PREVIEW_OPTIONS,
  DOCX_PREVIEW_RENDERER_ID,
} from "./docx-preview-contract";

describe("DOCX preview contract", () => {
  it("pins the renderer identity and visible-preview options", () => {
    expect(DOCX_PREVIEW_RENDERER_ID).toBe("catalyst-docx-preview/0.3.6");
    expect(DOCX_PREVIEW_CLASS_NAME).toBe("docx-preview");
    expect(DOCX_PREVIEW_OPTIONS).toEqual({
      className: "docx-preview",
      inWrapper: false,
      ignoreWidth: false,
      ignoreHeight: false,
      ignoreFonts: false,
      breakPages: true,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
      useBase64URL: true,
      experimental: false,
    });
    expect(Object.isFrozen(DOCX_PREVIEW_OPTIONS)).toBe(true);
  });
});
