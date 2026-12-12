// Boundary: Unit tests for pure preview format detection.

import { describe, expect, it } from "vitest";

import {
  fileExtension,
  fileNameFromPath,
  isInlinePreviewable,
  previewTargetKey,
  previewKindForName,
} from "./preview-format";

describe("previewKindForName", () => {
  it("maps office and document extensions to inline kinds", () => {
    expect(previewKindForName("报告.docx")).toBe("docx");
    expect(previewKindForName("model.xlsx")).toBe("spreadsheet");
    expect(previewKindForName("data.csv")).toBe("spreadsheet");
    expect(previewKindForName("slides.pdf")).toBe("pdf");
    expect(previewKindForName("photo.PNG")).toBe("image");
    // Markdown is a finished deliverable here, so it renders rather than showing its own syntax;
    // Plain text reads directly; source formats receive the editor-like preview.
    expect(previewKindForName("notes.md")).toBe("markdown");
    expect(previewKindForName("notes.txt")).toBe("text");
    expect(previewKindForName("sources.json")).toBe("code");
    expect(previewKindForName("build.py")).toBe("code");
  });

  it("previews Office documents through Cata Office and leaves unknown types out", () => {
    expect(previewKindForName("deck.pptx")).toBe("presentation");
    expect(isInlinePreviewable(previewKindForName("deck.pptx"))).toBe(true);
    expect(previewKindForName("archive.zip")).toBe("unsupported");
    expect(isInlinePreviewable(previewKindForName("archive.zip"))).toBe(false);
  });

  it("treats known document formats as inline previewable", () => {
    for (const name of ["a.docx", "b.xlsx", "c.pdf", "d.png", "e.txt"]) {
      expect(isInlinePreviewable(previewKindForName(name))).toBe(true);
    }
  });
});

describe("fileExtension", () => {
  it("returns the lowercased trailing extension or empty string", () => {
    expect(fileExtension("Report.FINAL.DOCX")).toBe("docx");
    expect(fileExtension("noext")).toBe("");
    expect(fileExtension("")).toBe("");
  });
});

describe("fileNameFromPath", () => {
  it("uses the final path segment as the preview title", () => {
    expect(fileNameFromPath("/Users/kellen/deck.pptx")).toBe("deck.pptx");
    expect(fileNameFromPath("C:\\work\\model.xlsx")).toBe("model.xlsx");
    expect(fileNameFromPath("D:/reports/brief.docx")).toBe("brief.docx");
  });
});

describe("previewTargetKey", () => {
  it("keys workspace files by root and relative path", () => {
    expect(
      previewTargetKey({
        path: "C:/managed/thread-1/w/docs/report.md",
        name: "report.md",
        rootKey: "thread:thread-1",
        relativePath: "docs/report.md",
      }),
    ).toBe("thread:thread-1\0docs/report.md");
  });

  it("normalizes equivalent Windows absolute paths", () => {
    expect(
      previewTargetKey({
        path: "\\\\?\\D:\\Work\\Report.md",
        name: "Report.md",
      }),
    ).toBe(
      previewTargetKey({
        path: "d:/work/report.md",
        name: "report.md",
      }),
    );
  });
});
