// Boundary: pure Composer attachment tree and presentation helpers.

import { describe, expect, it } from "vitest";

import type { TurnAttachment } from "../../local-backend/contracts";
import {
  attachmentLeafCount,
  attachmentLimitNotice,
  copyAttachment,
  mergeAttachmentsWithinLimit,
  middleTruncateName,
  serializeTurnAttachment,
} from "./composer-attachments";

function file(path: string, overrides: Partial<TurnAttachment> = {}): TurnAttachment {
  return { kind: "file", name: path.split("/").at(-1) ?? path, path, ...overrides };
}

describe("composer attachment helpers", () => {
  it("replaces matching paths, deep-copies trees, and rejects additions beyond the leaf limit", () => {
    const original = file("/docs", {
      entryKind: "directory",
      files: [file("/docs/old.md")],
      name: "docs",
    });
    const replacement = file("/docs", {
      entryKind: "directory",
      files: [file("/docs/new.md"), file("/docs/notes.md")],
      name: "renamed-docs",
    });

    const accepted = mergeAttachmentsWithinLimit([original], [replacement], 2);
    expect(accepted).toEqual({ attachments: [replacement], rejected: false });
    expect(accepted.attachments[0]).not.toBe(replacement);
    expect(accepted.attachments[0]?.files).not.toBe(replacement.files);

    const rejected = mergeAttachmentsWithinLimit([original], [replacement], 1);
    expect(rejected).toEqual({ attachments: [original], rejected: true });
    expect(rejected.attachments[0]).not.toBe(original);
    expect(rejected.attachments[0]?.files).not.toBe(original.files);
  });

  it("counts nested directory leaves recursively", () => {
    const nested = file("/docs", {
      entryKind: "directory",
      files: [
        file("/docs/a.md"),
        file("/docs/nested", {
          entryKind: "directory",
          files: [file("/docs/nested/b.md"), file("/docs/nested/c.md")],
        }),
      ],
    });

    expect(attachmentLeafCount([nested, file("/outside.md")])).toBe(4);
  });

  it("serializes attachment trees without Renderer-only metadata", () => {
    const attachment = file("/images", {
      draftRole: "imageEditTarget",
      entryKind: "directory",
      files: [file("/images/source.png", {
        draftRole: "imageEditTarget",
        kind: "image",
        previewUrl: "data:image/png;base64,cG5n",
      })],
      previewUrl: "directory-preview",
    });

    expect(serializeTurnAttachment(attachment)).toEqual({
      entryKind: "directory",
      files: [{ kind: "image", name: "source.png", path: "/images/source.png" }],
      kind: "file",
      name: "images",
      path: "/images",
    });
  });

  it("deep-copies attachment descendants", () => {
    const attachment = file("/docs", {
      entryKind: "directory",
      files: [file("/docs/a.md")],
    });

    const copied = copyAttachment(attachment);
    copied.files![0]!.name = "changed.md";

    expect(attachment.files![0]!.name).toBe("a.md");
  });

  it("keeps the curated limit notice and otherwise reports the configured limit", () => {
    expect(attachmentLimitNotice(22)).toContain("系统还会加入 10 个精选数据文件");
    expect(attachmentLimitNotice(32)).toBe("每轮最多添加 32 个附件文件。");
  });

  it("preserves file extensions while middle-truncating long names", () => {
    expect(middleTruncateName("short.md", "file", 12)).toBe("short.md");
    expect(middleTruncateName("a-very-long-report-name.md", "file", 16)).toBe("a-very-lo…ame.md");
    expect(middleTruncateName("a-very-long-directory", "directory", 16)).toBe("a-very-lo…ectory");
  });
});
