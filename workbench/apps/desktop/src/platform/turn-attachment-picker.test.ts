import { afterEach, describe, expect, it, vi } from "vitest";

import { importTurnAttachments, pickTurnAttachments } from "./turn-attachment-picker";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pickTurnAttachments", () => {
  it("maps selected files to bounded document and image descriptors", async () => {
    const dialog = vi.fn(async () => ["/tmp/brief.pdf", "/tmp/chart.PNG"]);

    await expect(pickTurnAttachments(dialog)).resolves.toEqual([
      { name: "brief.pdf", path: "/tmp/brief.pdf", kind: "file" },
      { name: "chart.PNG", path: "/tmp/chart.PNG", kind: "image" },
    ]);
  });

  it("returns an empty draft when the dialog is cancelled", async () => {
    await expect(pickTurnAttachments(async () => null)).resolves.toEqual([]);
  });

  it("raises the exact native picker diagnostic", async () => {
    await expect(pickTurnAttachments(async () => ({
      status: "failed",
      code: "attachment_pick_failed",
      message: "The attachment chooser could not be opened.",
      diagnostic: {
        source: "electron",
        rawCode: "E_DIALOG",
        rawMessage: "native chooser initialization failed",
      },
    }))).rejects.toMatchObject({
      code: "attachment_pick_failed",
      diagnostic: {
        source: "electron",
        rawCode: "E_DIALOG",
        rawMessage: "native chooser initialization failed",
        rawAction: null,
      },
    });
  });

  it.each([
    "attachment_inspect_failed",
    "attachment_inspect_partial_failed",
  ])("does not disguise %s as a cancelled or successful selection", async (code) => {
    await expect(pickTurnAttachments(async () => ({
      status: "failed",
      code,
      message: "The selected attachments could not be inspected.",
      diagnostic: {
        source: "electron",
        rawCode: "EACCES",
        rawMessage: "selected attachment was unreadable",
      },
    }))).rejects.toMatchObject({
      code,
      diagnostic: { rawCode: "EACCES", rawMessage: "selected attachment was unreadable" },
    });
  });

  it("returns a stable count error instead of silently truncating selection", async () => {
    const paths = Array.from({ length: 33 }, (_, index) => `/tmp/${index}.txt`);
    await expect(pickTurnAttachments(async () => paths)).rejects.toMatchObject({
      code: "attachment_count_limit_exceeded",
      retryable: false,
    });
  });
});

describe("importTurnAttachments", () => {
  const sizedFile = (name: string, size: number): File => ({ name, size } as File);

  it("rejects invalid sizes and excessive counts before invoking the bridge", async () => {
    const importTurnAttachmentsBridge = vi.fn();
    vi.stubGlobal("catalystDesktop", { importTurnAttachments: importTurnAttachmentsBridge });

    for (const size of [-1, NaN, Infinity, 0.5]) {
      await expect(importTurnAttachments([sizedFile("invalid.bin", size)]))
        .rejects.toMatchObject({ code: "attachment_import_invalid", retryable: false });
    }
    await expect(importTurnAttachments(Array.from(
      { length: 33 },
      (_, index) => sizedFile(`${index}.txt`, 1),
    ))).rejects.toMatchObject({ code: "attachment_count_limit_exceeded" });
    expect(importTurnAttachmentsBridge).not.toHaveBeenCalled();
  });

  it("lets the host resolve paths before applying byte budgets to any file type", async () => {
    const files = ["资料.zip", "backup.7z", "report.pdf", "deck.pptx", "video.mp4", "unknown.custom"]
      .map((name) => sizedFile(name, 100 * 1024 * 1024));
    const bridge = vi.fn(async (selected: File[]) => selected.map((file) => ({
      name: file.name, path: `/tmp/${file.name}`, kind: "file" as const,
    })));
    vi.stubGlobal("catalystDesktop", { importTurnAttachments: bridge });
    await expect(importTurnAttachments(files)).resolves.toHaveLength(files.length);
    expect(bridge).toHaveBeenCalledWith(files);
  });

  it("delegates an admitted File array through one bulk bridge call", async () => {
    const files = [sizedFile("a.bin", 4), sizedFile("b.bin", 5)];
    const importTurnAttachmentsBridge = vi.fn(async (selected: File[]) => selected.map((file) => ({
      kind: "file" as const,
      name: file.name,
      path: `/tmp/${file.name}`,
    })));
    vi.stubGlobal("catalystDesktop", {
      importTurnAttachments: importTurnAttachmentsBridge,
    });

    await expect(importTurnAttachments(files)).resolves.toEqual([
      { kind: "file", name: "a.bin", path: "/tmp/a.bin" },
      { kind: "file", name: "b.bin", path: "/tmp/b.bin" },
    ]);
    expect(importTurnAttachmentsBridge).toHaveBeenCalledOnce();
    expect(importTurnAttachmentsBridge).toHaveBeenCalledWith(files);
  });

  it("does not represent successful files from a failed native batch as accepted", async () => {
    vi.stubGlobal("catalystDesktop", {
      importTurnAttachments: vi.fn(async () => ({
        status: "failed" as const,
        code: "attachment_inspect_partial_failed",
        message: "Some selected attachments could not be inspected.",
      })),
    });

    await expect(importTurnAttachments([
      sizedFile("good.bin", 1),
      sizedFile("bad.bin", 1),
    ])).rejects.toMatchObject({
      code: "attachment_inspect_partial_failed",
    });
  });
});
