import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ItemResource, TurnAttachment } from "../../local-backend/contracts";
import type { ConversationImageThumbnail } from "../../platform/turn-attachments";
import { clearConversationThumbnailCache } from "./conversation-image-loader";
import { ImageGenerationItem } from "./ImageGenerationItem";

function imageItem(overrides: Partial<ItemResource> = {}): ItemResource {
  return {
    id: "image-1",
    kind: "imageGeneration",
    state: "completed",
    text: "黑洞中冲出的复古列车",
    savedPath: "/private/tmp/generated.png",
    ...overrides,
  };
}

describe("ImageGenerationItem", () => {
  const inspect = vi.fn<(path: string) => Promise<TurnAttachment | null>>();
  const inspectThumbnail = vi.fn<(path: string) => Promise<ConversationImageThumbnail | null>>();
  const reveal = vi.fn(async () => ({ status: "shown" as const }));

  beforeEach(() => {
    clearConversationThumbnailCache();
    inspect.mockReset();
    inspectThumbnail.mockReset();
    reveal.mockClear();
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: {
        platform: "darwin",
        inspectConversationImageThumbnail: inspectThumbnail,
        inspectTurnAttachment: inspect,
        revealTurnAttachment: reveal,
      },
    });
  });

  afterEach(() => {
    cleanup();
    clearConversationThumbnailCache();
  });

  it("renders provider-neutral motion without inspecting while streaming", () => {
    render(<ImageGenerationItem item={imageItem({ state: "streaming", savedPath: undefined })} />);

    expect(screen.getByRole("status")).toHaveTextContent("正在生成图片");
    expect(document.querySelector(".image-generation-status-card")).toBeVisible();
    expect(document.querySelector(".image-generation-placeholder")).toBeNull();
    expect(inspect).not.toHaveBeenCalled();
    expect(inspectThumbnail).not.toHaveBeenCalled();
    expect(screen.queryByText(/Seedream|Imagen|doubao-seedream/i)).toBeNull();
  });

  it("loads a completed image, previews it, and reveals its file without exposing its path", async () => {
    inspect.mockResolvedValue({
      name: "generated.png",
      path: "/private/tmp/generated.png",
      kind: "image",
      previewUrl: "data:image/png;base64,cG5n",
    });
    inspectThumbnail.mockResolvedValue({
      height: 512,
      modifiedAtMs: 10,
      name: "generated.png",
      path: "/private/tmp/generated.png",
      previewUrl: "data:image/png;base64,dGh1bWI=",
      width: 512,
    });
    render(<ImageGenerationItem item={imageItem()} />);

    expect(await screen.findByRole("img", { name: "黑洞中冲出的复古列车" })).toBeVisible();
    expect(document.body).not.toHaveTextContent("/private/tmp/generated.png");

    fireEvent.click(screen.getByRole("button", { name: "查看大图" }));
    expect(screen.getByRole("dialog", { name: "generated.png 图片预览" })).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    expect(screen.queryByRole("button", { name: "在 Finder 中显示" })).toBeNull();
  });

  it("offers explicit text and annotation editing", async () => {
    inspect.mockResolvedValue({
      name: "generated.png",
      path: "/private/tmp/generated.png",
      kind: "image",
      previewUrl: "data:image/png;base64,cG5n",
    });
    inspectThumbnail.mockResolvedValue({
      height: 512,
      modifiedAtMs: 10,
      name: "generated.png",
      path: "/private/tmp/generated.png",
      previewUrl: "data:image/png;base64,dGh1bWI=",
      width: 512,
    });
    render(<ImageGenerationItem item={imageItem()} onAnnotate={vi.fn()} onEdit={vi.fn()} />);

    const annotate = await screen.findByRole("button", { name: "标注局部编辑" });
    expect(annotate).toBeVisible();
    expect(screen.getByRole("button", { name: "编辑这张图" })).toBeVisible();

    fireEvent.click(annotate);
    expect(await screen.findByRole("dialog", { name: "图片交互编辑器" })).toBeVisible();
  });

  it("falls back without leaking host errors when preview inspection fails", async () => {
    inspectThumbnail.mockRejectedValue(new Error("/private/tmp/generated.png is missing"));
    render(<ImageGenerationItem item={imageItem()} />);

    expect(await screen.findByText("图片预览不可用")).toBeVisible();
    expect(screen.queryByRole("img")).toBeNull();
    expect(document.body).not.toHaveTextContent("/private/tmp/generated.png is missing");
    expect(screen.queryByRole("button", { name: "在 Finder 中显示" })).toBeNull();
  });

  it("ignores an inspection result for an obsolete saved path", async () => {
    let resolveFirst: ((value: ConversationImageThumbnail | null) => void) | undefined;
    inspectThumbnail
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({
        height: 512,
        modifiedAtMs: 11,
        name: "new.png",
        path: "/private/tmp/new.png",
        previewUrl: "data:image/png;base64,bmV3",
        width: 512,
      });
    const { rerender } = render(<ImageGenerationItem item={imageItem()} />);
    rerender(<ImageGenerationItem item={imageItem({ savedPath: "/private/tmp/new.png", text: "新图片" })} />);

    expect(await screen.findByRole("img", { name: "新图片" })).toHaveAttribute(
      "src",
      "data:image/png;base64,bmV3",
    );
    resolveFirst?.({
      height: 512,
      modifiedAtMs: 10,
      name: "old.png",
      path: "/private/tmp/generated.png",
      previewUrl: "data:image/png;base64,b2xk",
      width: 512,
    });
    await Promise.resolve();
    expect(screen.getByRole("img", { name: "新图片" })).toHaveAttribute(
      "src",
      "data:image/png;base64,bmV3",
    );
  });
});
