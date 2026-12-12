import { afterEach, describe, expect, it, vi } from "vitest";

import {
  copyImage,
  importTurnAttachment,
  importTurnAttachments,
  inspectConversationImageThumbnail,
  inspectTurnAttachment,
  inspectTurnAttachments,
  openTurnAttachment,
  revealTurnAttachment,
} from "./turn-attachments";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("turn attachment bridge", () => {
  it.each([true, false])("finishes staging according to the draft receipt (accepted=%s)", async (accepted) => {
    const selected = [{ name: "file.zip", path: "/staged/file.zip", kind: "file" as const }];
    const bridge = {
      importTurnAttachments: vi.fn(async () => selected),
      finishAttachmentImport: vi.fn(async () => ({ status: accepted ? "retained" : "aborted" })),
      cancelAttachmentImport: vi.fn(async () => ({ status: "aborted" })),
    };
    vi.stubGlobal("catalystDesktop", bridge);
    const accept = vi.fn(() => accepted);
    const result = await importTurnAttachments([new File(["zip"], "file.zip")], "paste", { accept });
    expect(accept).toHaveBeenCalledWith(selected);
    expect(bridge.finishAttachmentImport).toHaveBeenCalledWith(expect.any(String), accepted);
    expect(result).toEqual(accepted ? selected : []);
    expect(bridge.cancelAttachmentImport).not.toHaveBeenCalled();
  });

  it("forwards cancellation while awaiting preload and never retains a late result", async () => {
    let resolve!: (files: []) => void;
    const bridge = {
      importTurnAttachments: vi.fn(() => new Promise<[]>((done) => { resolve = done; })),
      finishAttachmentImport: vi.fn(),
      cancelAttachmentImport: vi.fn(async () => ({ status: "aborted" })),
    };
    vi.stubGlobal("catalystDesktop", bridge);
    const controller = new AbortController();
    const accept = vi.fn();
    const pending = importTurnAttachments([new File(["zip"], "file.zip")], "paste", { signal: controller.signal, accept });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    expect(bridge.cancelAttachmentImport).toHaveBeenCalledWith(expect.any(String));
    resolve([]);
    await rejected;
    expect(accept).not.toHaveBeenCalled();
    expect(bridge.finishAttachmentImport).not.toHaveBeenCalled();
  });

  it("raises the exact native diagnostic for inspection and paste failures", async () => {
    const failure = {
      status: "failed" as const,
      code: "attachment_inspect_failed",
      message: "The attachment could not be inspected.",
      diagnostic: {
        source: "electron" as const,
        rawCode: "EACCES",
        rawMessage: "access denied by the local filesystem",
      },
    };
    vi.stubGlobal("catalystDesktop", {
      inspectTurnAttachment: vi.fn(async () => failure),
      importTurnAttachment: vi.fn(async () => failure),
      importTurnAttachments: vi.fn(async () => failure),
    });

    await expect(inspectTurnAttachment("/tmp/private.pdf")).rejects.toMatchObject({
      code: "attachment_inspect_failed",
      diagnostic: {
        source: "electron",
        rawCode: "EACCES",
        rawMessage: "access denied by the local filesystem",
        rawAction: null,
      },
    });
    await expect(importTurnAttachment(new File(["x"], "private.pdf")))
      .rejects.toMatchObject({ code: "attachment_inspect_failed" });
    await expect(importTurnAttachments([new File(["x"], "private.pdf")]))
      .rejects.toMatchObject({ code: "attachment_inspect_failed" });
  });

  it("preserves non-retryable attachment admission failures from preload", async () => {
    vi.stubGlobal("catalystDesktop", {
      importTurnAttachment: vi.fn(async () => ({
        status: "failed" as const,
        action: "Remove the oversized attachment and retry.",
        code: "attachment_size_limit_exceeded",
        message: "Each attachment must be 48 MiB or smaller.",
        retryable: false,
      })),
      importTurnAttachments: vi.fn(async () => ({
        status: "failed" as const,
        action: "Remove attachments until the total is within the limit.",
        code: "attachment_aggregate_size_limit_exceeded",
        message: "Selected attachments must total 256 MiB or less.",
        retryable: false,
      })),
    });

    await expect(importTurnAttachment(new File(["x"], "large.bin"))).rejects.toMatchObject({
      action: "Remove the oversized attachment and retry.",
      code: "attachment_size_limit_exceeded",
      retryable: false,
    });
    await expect(importTurnAttachments([new File(["x"], "a.bin")])).rejects.toMatchObject({
      code: "attachment_aggregate_size_limit_exceeded",
      retryable: false,
    });
  });

  it("propagates batch aggregate admission failures without accepting partial results", async () => {
    const failure = {
      status: "failed" as const,
      action: "Remove attachments until the total is within the limit.",
      code: "attachment_aggregate_size_limit_exceeded",
      message: "Selected attachments must total 256 MiB or less.",
      retryable: false,
    };
    const inspectTurnAttachmentsBridge = vi.fn(async () => failure);
    vi.stubGlobal("catalystDesktop", {
      inspectTurnAttachments: inspectTurnAttachmentsBridge,
    });
    const paths = ["/tmp/a.bin", "/tmp/b.bin"];

    await expect(inspectTurnAttachments(paths)).rejects.toMatchObject({
      code: "attachment_aggregate_size_limit_exceeded",
      retryable: false,
    });
    expect(inspectTurnAttachmentsBridge).toHaveBeenCalledOnce();
    expect(inspectTurnAttachmentsBridge).toHaveBeenCalledWith(paths);
  });

  it("delegates attachment actions once and raises their exact native failures", async () => {
    const file = new File(["image"], "chart.png", { type: "image/png" });
    const attachment = {
      kind: "image" as const,
      name: "chart.png",
      path: "/tmp/chart.png",
      previewUrl: "data:image/png;base64,aW1hZ2U=",
    };
    const desktop = {
      copyImage: vi.fn(async () => ({
        status: "failed" as const,
        code: "clipboard_busy",
        message: "The image could not be copied.",
        diagnostic: {
          source: "electron" as const,
          rawCode: "CLIPBOARD_LOCKED",
          rawMessage: "another process owns the clipboard",
        },
      })),
      importTurnAttachment: vi.fn(async () => attachment),
      importTurnAttachments: vi.fn(async () => [attachment]),
      inspectConversationImageThumbnail: vi.fn(async () => ({
        height: 288,
        modifiedAtMs: 10,
        name: "chart.png",
        path: "/tmp/chart.png",
        previewUrl: "data:image/png;base64,dGh1bWI=",
        width: 512,
      })),
      inspectTurnAttachment: vi.fn(async () => attachment),
      inspectTurnAttachments: vi.fn(async () => [attachment]),
      openTurnAttachment: vi.fn(async () => ({
        status: "failed" as const,
        code: "attachment_open_failed",
        message: "The attachment could not be opened.",
        diagnostic: {
          source: "electron" as const,
          rawCode: "ENOENT",
          rawMessage: "the selected attachment no longer exists",
        },
      })),
      revealTurnAttachment: vi.fn(async () => ({ status: "shown" as const })),
    };
    vi.stubGlobal("catalystDesktop", desktop);

    await expect(inspectTurnAttachment("/tmp/chart.png")).resolves.toEqual(attachment);
    await expect(inspectConversationImageThumbnail("/tmp/chart.png")).resolves.toMatchObject({
      height: 288,
      width: 512,
    });
    await expect(importTurnAttachment(file)).resolves.toEqual(attachment);
    await expect(importTurnAttachments([file])).resolves.toEqual([attachment]);
    await expect(openTurnAttachment("/tmp/chart.png")).rejects.toMatchObject({
      code: "attachment_open_failed",
      diagnostic: {
        source: "electron",
        rawCode: "ENOENT",
        rawMessage: "the selected attachment no longer exists",
        rawAction: null,
      },
    });
    await expect(revealTurnAttachment("/tmp/chart.png"))
      .resolves.toEqual({ status: "shown" });
    await expect(copyImage("/tmp/chart.png")).rejects.toMatchObject({
      code: "clipboard_busy",
      diagnostic: {
        source: "electron",
        rawCode: "CLIPBOARD_LOCKED",
        rawMessage: "another process owns the clipboard",
        rawAction: null,
      },
    });

    expect(desktop.inspectTurnAttachment).toHaveBeenCalledOnce();
    expect(desktop.inspectTurnAttachment).toHaveBeenCalledWith("/tmp/chart.png");
    expect(desktop.inspectConversationImageThumbnail).toHaveBeenCalledOnce();
    expect(desktop.inspectConversationImageThumbnail).toHaveBeenCalledWith("/tmp/chart.png");
    expect(desktop.importTurnAttachment).toHaveBeenCalledOnce();
    expect(desktop.importTurnAttachment).toHaveBeenCalledWith(file);
    expect(desktop.importTurnAttachments).toHaveBeenCalledOnce();
    expect(desktop.importTurnAttachments).toHaveBeenCalledWith([file]);
    expect(desktop.openTurnAttachment).toHaveBeenCalledOnce();
    expect(desktop.openTurnAttachment).toHaveBeenCalledWith("/tmp/chart.png");
    expect(desktop.revealTurnAttachment).toHaveBeenCalledOnce();
    expect(desktop.revealTurnAttachment).toHaveBeenCalledWith("/tmp/chart.png");
    expect(desktop.copyImage).toHaveBeenCalledOnce();
    expect(desktop.copyImage).toHaveBeenCalledWith("/tmp/chart.png");
  });
});
