import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AttachmentPreviewDialog } from "./AttachmentPreviewDialog";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AttachmentPreviewDialog", () => {
  it("shows the thumbnail immediately and swaps to the full source when it arrives", async () => {
    let resolveFull!: (source: string | null) => void;
    const loadFullSource = vi.fn(() => new Promise<string | null>((resolve) => {
      resolveFull = resolve;
    }));

    render(
      <AttachmentPreviewDialog
        loadFullSource={loadFullSource}
        name="chart.png"
        onClose={vi.fn()}
        source="data:image/png;base64,dGh1bWI="
      />,
    );

    expect(screen.getByRole("img", { name: "chart.png" }))
      .toHaveAttribute("src", "data:image/png;base64,dGh1bWI=");
    expect(loadFullSource).toHaveBeenCalledOnce();
    resolveFull("data:image/png;base64,ZnVsbA==");
    await waitFor(() => expect(screen.getByRole("img", { name: "chart.png" }))
      .toHaveAttribute("src", "data:image/png;base64,ZnVsbA=="));
  });

  it("retains the thumbnail and records a rejected full-source preload", async () => {
    const record = vi.fn(async () => undefined);
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("catalystDesktop", { diagnostics: { record } });
    const error = new Error("full image lease expired");

    render(
      <AttachmentPreviewDialog
        loadFullSource={vi.fn(async () => { throw error; })}
        name="chart.png"
        onClose={vi.fn()}
        source="data:image/png;base64,dGh1bWI="
      />,
    );

    expect(screen.getByRole("img", { name: "chart.png" }))
      .toHaveAttribute("src", "data:image/png;base64,dGh1bWI=");
    await waitFor(() => expect(record).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      operation: "attachment.preview.fullSource",
    })));
    expect(consoleWarn).toHaveBeenCalledWith(
      "[attachment-preview] full source preload failed",
      error,
    );
    expect(screen.getByRole("img", { name: "chart.png" }))
      .toHaveAttribute("src", "data:image/png;base64,dGh1bWI=");
    consoleWarn.mockRestore();
  });

  it("owns focus, refuses pointer dismissal, closes with Escape, and restores focus", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "open preview";
    document.body.append(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const view = render(
      <AttachmentPreviewDialog
        name="chart.png"
        onClose={onClose}
        source="data:image/png;base64,cG5n"
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "关闭图片预览" })).toHaveFocus();
    });
    fireEvent.mouseDown(screen.getByRole("dialog", { name: "chart.png 图片预览" }).parentElement!);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    view.rerender(<></>);
    await waitFor(() => expect(trigger).toHaveFocus());
    trigger.remove();
  });

  it("shows the exact native diagnostic when copying the image fails", async () => {
    vi.stubGlobal("catalystDesktop", {
      copyImage: vi.fn(async () => ({
        status: "failed" as const,
        code: "attachment_copy_image_failed",
        message: "The image could not be copied.",
        diagnostic: {
          source: "electron" as const,
          rawCode: "CLIPBOARD_LOCKED",
          rawMessage: "another process owns the clipboard",
        },
      })),
    });
    render(
      <AttachmentPreviewDialog
        name="chart.png"
        onClose={vi.fn()}
        path="/tmp/chart.png"
        source="data:image/png;base64,cG5n"
      />,
    );

    fireEvent.contextMenu(screen.getByRole("img", { name: "chart.png" }));

    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "attachment_copy_image_failed",
    );
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("another process owns the clipboard");
  });

  it("does not let an older copy failure replace a newer successful retry", async () => {
    let finishFirst!: (result: unknown) => void;
    const copyImage = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce({ status: "copied" as const });
    vi.stubGlobal("catalystDesktop", { copyImage });
    render(
      <AttachmentPreviewDialog
        name="chart.png"
        onClose={vi.fn()}
        path="/tmp/chart.png"
        source="data:image/png;base64,cG5n"
      />,
    );

    const image = screen.getByRole("img", { name: "chart.png" });
    fireEvent.contextMenu(image);
    fireEvent.contextMenu(image);
    await act(async () => {
      finishFirst({
        status: "failed",
        code: "obsolete_copy_failed",
        message: "The old copy failed.",
        diagnostic: { source: "electron", rawMessage: "old clipboard request expired" },
      });
      await Promise.resolve();
    });

    expect(copyImage).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
