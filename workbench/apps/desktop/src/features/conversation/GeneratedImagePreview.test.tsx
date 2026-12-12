// Boundary: Renderer tests for generated-image presentation and actions.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TurnAttachment } from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import type { ConversationImageThumbnail } from "../../platform/turn-attachments";
import { clearConversationThumbnailCache } from "./conversation-image-loader";
import { GeneratedImagePreview } from "./GeneratedImagePreview";

const descriptor = {
  id: "image-1",
  description: "湖泊",
  savedPath: "/private/generated.png",
};
const readyAttachment: TurnAttachment = {
  kind: "image",
  name: "generated.png",
  path: "/private/generated.png",
  previewUrl: "data:image/png;base64,cG5n",
};
const readyThumbnail = {
  height: 288,
  modifiedAtMs: 10,
  name: "generated.png",
  path: "/private/generated.png",
  previewUrl: "data:image/png;base64,dGh1bWI=",
  width: 512,
};

describe("GeneratedImagePreview", () => {
  const inspectFull = vi.fn<(path: string) => Promise<TurnAttachment | null>>();
  const inspectThumbnail = vi.fn();
  const reveal = vi.fn<(path: string) => Promise<{ status: "shown" }>>();
  const copyImage = vi.fn<(path: string) => Promise<{ status: "copied" }>>();

  beforeEach(() => {
    clearConversationThumbnailCache();
    inspectFull.mockReset();
    inspectThumbnail.mockReset();
    reveal.mockReset();
    copyImage.mockReset();
    reveal.mockResolvedValue({ status: "shown" });
    copyImage.mockResolvedValue({ status: "copied" });
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: {
        copyImage,
        inspectConversationImageThumbnail: inspectThumbnail,
        inspectTurnAttachment: inspectFull,
        revealTurnAttachment: reveal,
      },
    });
  });

  it("reveals the generated file from the image card without rendering its path", async () => {
    inspectThumbnail.mockResolvedValue(readyThumbnail);
    render(<GeneratedImagePreview image={descriptor} />);

    fireEvent.click(await screen.findByRole("button", { name: "在文件夹中显示" }));

    expect(reveal).toHaveBeenCalledWith("/private/generated.png");
    expect(inspectFull).not.toHaveBeenCalled();
    expect(document.body).not.toHaveTextContent("/private/generated.png");
  });

  afterEach(() => {
    cleanup();
    clearConversationThumbnailCache();
  });

  it("securely loads a thumbnail and exposes explicit edit actions", async () => {
    const onEdit = vi.fn(async () => undefined);
    const onAnnotate = vi.fn(async () => undefined);
    inspectThumbnail.mockResolvedValue(readyThumbnail);
    inspectFull.mockResolvedValue(readyAttachment);

    render(<GeneratedImagePreview
      image={descriptor}
      onAnnotate={onAnnotate}
      onEdit={onEdit}
    />);

    const image = await screen.findByRole("img", { name: "湖泊" });
    expect(image).toHaveAttribute("src", readyThumbnail.previewUrl);
    expect(image).toHaveAttribute("loading", "lazy");
    expect(image).toHaveAttribute("decoding", "async");
    expect(inspectFull).not.toHaveBeenCalled();
    expect(image.closest(".generated-image-preview")).toBeVisible();
    expect(document.body).not.toHaveTextContent("/private/generated.png");
    fireEvent.contextMenu(image);
    expect(copyImage).toHaveBeenCalledWith("/private/generated.png");

    fireEvent.click(screen.getByRole("button", { name: "编辑这张图" }));
    await waitFor(() => expect(onEdit).toHaveBeenCalledWith(readyAttachment));

    fireEvent.click(screen.getByRole("button", { name: "标注局部编辑" }));
    expect(await screen.findByRole("dialog", { name: "图片交互编辑器" })).toBeVisible();
  });

  it("opens the existing large preview in a body portal and closes with Escape", async () => {
    inspectThumbnail.mockResolvedValue(readyThumbnail);
    inspectFull.mockResolvedValue(readyAttachment);
    const { container } = render(<p><GeneratedImagePreview image={descriptor} /></p>);

    fireEvent.click(await screen.findByRole("button", { name: "查看大图" }));
    expect(screen.getByRole("dialog", { name: "generated.png 图片预览" })).toBeVisible();
    expect(inspectFull).toHaveBeenCalledWith("/private/generated.png");
    await waitFor(() => expect(screen.getByRole("img", { name: "generated.png" }))
      .toHaveAttribute("src", readyAttachment.previewUrl));
    expect(container.querySelector("p [role=dialog]")).toBeNull();
    expect(document.body.querySelector("[role=dialog]")).not.toBeNull();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("hides missing paths and inspection failures", async () => {
    inspectThumbnail.mockRejectedValue(new Error("/private/generated.png missing"));
    const { rerender } = render(<GeneratedImagePreview image={descriptor} />);

    expect(await screen.findByText("图片预览不可用")).toBeVisible();
    expect(screen.queryByRole("img")).toBeNull();
    expect(document.body).not.toHaveTextContent("/private/generated.png");

    rerender(<GeneratedImagePreview image={{ ...descriptor, savedPath: undefined }} />);
    expect(screen.getByText("图片预览不可用")).toBeVisible();
  });

  it("shows a fixed local error when edit preparation rejects", async () => {
    inspectThumbnail.mockResolvedValue(readyThumbnail);
    inspectFull.mockResolvedValue(readyAttachment);
    const onEdit = vi.fn(async () => {
      throw new Error("/private/generated.png could not be imported");
    });
    render(<GeneratedImagePreview image={descriptor} onEdit={onEdit} />);

    fireEvent.click(await screen.findByRole("button", { name: "编辑这张图" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法准备图片编辑。");
    expect(document.body).not.toHaveTextContent("could not be imported");
  });

  it("shows an exact structured image-edit failure without duplicating the notice", async () => {
    inspectThumbnail.mockResolvedValue(readyThumbnail);
    inspectFull.mockResolvedValue(readyAttachment);
    const onEdit = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "image_edit_import_failed",
        message: "The generated image could not be attached for editing.",
        action: "Reload the image and retry.",
        diagnostic: {
          source: "local-core",
          rawCode: "IMAGE_ATTACHMENT_REJECTED",
          rawMessage: "generated image import reservation expired",
          rawAction: null,
        },
      });
    });
    render(<GeneratedImagePreview image={descriptor} onEdit={onEdit} />);

    fireEvent.click(await screen.findByRole("button", { name: "编辑这张图" }));

    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "image_edit_import_failed",
    );
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("generated image import reservation expired");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("ignores an obsolete inspection result", async () => {
    let resolveFirst: ((value: ConversationImageThumbnail | null) => void) | undefined;
    inspectThumbnail
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({
        ...readyThumbnail,
        name: "new.png",
        path: "/private/new.png",
        previewUrl: "data:image/png;base64,bmV3",
      });
    const { rerender } = render(<GeneratedImagePreview image={descriptor} />);
    rerender(<GeneratedImagePreview image={{
      ...descriptor,
      description: "新图片",
      savedPath: "/private/new.png",
    }} />);

    expect(await screen.findByRole("img", { name: "新图片" }))
      .toHaveAttribute("src", "data:image/png;base64,bmV3");
    resolveFirst?.(readyThumbnail);
    await Promise.resolve();
    expect(screen.getByRole("img", { name: "新图片" }))
      .toHaveAttribute("src", "data:image/png;base64,bmV3");
  });

  it("does not let an older image action overwrite the newly selected image", async () => {
    let rejectOldEdit!: (error: unknown) => void;
    const onEdit = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectOldEdit = reject;
    }));
    inspectThumbnail
      .mockResolvedValueOnce(readyThumbnail)
      .mockResolvedValueOnce({
        ...readyThumbnail,
        name: "new.png",
        path: "/private/new.png",
        previewUrl: "data:image/png;base64,bmV3",
      });
    inspectFull.mockResolvedValue(readyAttachment);
    const { rerender } = render(<GeneratedImagePreview image={descriptor} onEdit={onEdit} />);

    fireEvent.click(await screen.findByRole("button", { name: "编辑这张图" }));
    await waitFor(() => expect(onEdit).toHaveBeenCalledOnce());
    rerender(<GeneratedImagePreview
      image={{ ...descriptor, description: "新图片", savedPath: "/private/new.png" }}
      onEdit={onEdit}
    />);
    await screen.findByRole("img", { name: "新图片" });
    await act(async () => {
      rejectOldEdit(new LocalApiError(409, {
        code: "obsolete_image_edit_failed",
        message: "The old image could not be edited.",
        diagnostic: { source: "local-core", rawCode: null, rawMessage: "old image lease expired", rawAction: null },
      }));
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "编辑这张图" })).toBeEnabled();
  });

  it("does not inject an old image after its full inspection is retired", async () => {
    let finishOldInspection!: (attachment: TurnAttachment | null) => void;
    inspectThumbnail
      .mockResolvedValueOnce(readyThumbnail)
      .mockResolvedValueOnce({
        ...readyThumbnail,
        name: "new.png",
        path: "/private/new.png",
        previewUrl: "data:image/png;base64,bmV3",
      });
    inspectFull.mockImplementationOnce(() => new Promise((resolve) => {
      finishOldInspection = resolve;
    }));
    const onEdit = vi.fn(async () => undefined);
    const { rerender } = render(<GeneratedImagePreview image={descriptor} onEdit={onEdit} />);

    fireEvent.click(await screen.findByRole("button", { name: "编辑这张图" }));
    await waitFor(() => expect(inspectFull).toHaveBeenCalledWith(descriptor.savedPath));
    rerender(<GeneratedImagePreview
      image={{ ...descriptor, description: "新图片", savedPath: "/private/new.png" }}
      onEdit={onEdit}
    />);
    await screen.findByRole("img", { name: "新图片" });
    await act(async () => {
      finishOldInspection(readyAttachment);
      await Promise.resolve();
    });

    expect(onEdit).not.toHaveBeenCalled();
  });
});
