// Boundary: Renderer tests for user attachment presentation and actions.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearConversationThumbnailCache } from "./conversation-image-loader";
import { UserMessageAttachments } from "./UserMessageAttachments";

describe("UserMessageAttachments", () => {
  const copyImage = vi.fn(async () => ({ status: "copied" as const }));
  const inspectFull = vi.fn(async (path: string) => ({
    name: "chart.png",
    path,
    kind: "image" as const,
    previewUrl: "data:image/png;base64,ZnVsbA==",
  }));
  beforeEach(() => {
    clearConversationThumbnailCache();
    copyImage.mockClear();
    inspectFull.mockClear();
    Object.defineProperty(window, "catalystDesktop", { configurable: true, value: {
      inspectConversationImageThumbnail: vi.fn(async (path: string) => ({
        height: 288,
        modifiedAtMs: 10,
        name: "chart.png",
        path,
        previewUrl: "data:image/png;base64,dGh1bWI=",
        width: 512,
      })),
      inspectTurnAttachment: inspectFull,
      copyImage,
      openTurnAttachment: vi.fn(async () => ({ status: "opened" as const })),
      revealTurnAttachment: vi.fn(async () => ({ status: "shown" as const })),
    } });
  });
  afterEach(() => {
    cleanup();
    clearConversationThumbnailCache();
  });

  it("renders introduced context and attachment A layout above the message payload", async () => {
    const { container } = render(
      <UserMessageAttachments
        attachments={[
          { name: "chart.png", path: "/tmp/chart.png", kind: "image" },
          { name: "brief.pdf", path: "/tmp/brief.pdf", kind: "file" },
          {
            name: "research",
            path: "/tmp/research",
            kind: "file",
            entryKind: "directory",
            files: [{ name: "a.md", path: "/tmp/research/a.md", kind: "file" }],
          },
        ]}
      />,
    );
    const pdf = screen.getByRole("button", { name: "打开文件 brief.pdf" });
    expect(pdf.querySelector('[data-file-icon="pdf"]')).toBeInTheDocument();
    const directory = screen.getByRole("button", { name: "显示文件夹 research" });
    expect(directory).toHaveTextContent("1 个文件");
    expect(directory.querySelector('[data-file-icon="folder"]')).toBeInTheDocument();
    expect(container.querySelector(".user-message-inputs")).toBeInTheDocument();
    const thumbnail = await screen.findByRole("img", { name: "chart.png 缩略图" });
    expect(thumbnail).toHaveAttribute("loading", "lazy");
    expect(thumbnail).toHaveAttribute("decoding", "async");
    expect(inspectFull).not.toHaveBeenCalled();
    fireEvent.contextMenu(thumbnail);
    expect(copyImage).toHaveBeenCalledWith("/tmp/chart.png");
    fireEvent.click(thumbnail.closest("button")!);
    expect(await screen.findByRole("dialog", { name: "chart.png 图片预览" })).toBeVisible();
    await waitFor(() => expect(inspectFull).toHaveBeenCalledWith("/tmp/chart.png"));
  });

  it("shows four attachments until expanded", async () => {
    render(
      <UserMessageAttachments
        attachments={Array.from({ length: 6 }, (_, index) => ({
          name: `${index}.txt`, path: `/tmp/${index}.txt`, kind: "file" as const,
        }))}
      />,
    );

    expect(screen.queryByRole("button", { name: "打开文件 4.txt" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开其余 2 个附件" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "打开文件 4.txt" })).toBeVisible());
  });

  it("numbers only image attachments in their original order", async () => {
    const view = render(
      <UserMessageAttachments
        attachments={[
          { name: "a.png", path: "/tmp/a.png", kind: "image" },
          { name: "brief.pdf", path: "/tmp/brief.pdf", kind: "file" },
          { name: "b.png", path: "/tmp/b.png", kind: "image" },
        ]}
      />,
    );

    const scoped = within(view.container);
    expect(await scoped.findByText("图1")).toBeVisible();
    expect(await scoped.findByText("图2")).toBeVisible();
    expect(scoped.getByRole("button", { name: "预览图片 图1 a.png" })).toBeVisible();
    expect(scoped.getByRole("button", { name: "预览图片 图2 b.png" })).toBeVisible();
    expect(scoped.getByRole("button", { name: "打开文件 brief.pdf" })).not.toHaveTextContent("图");
  });

  it("shows the exact native diagnostic when opening an attachment fails", async () => {
    window.catalystDesktop.openTurnAttachment = vi.fn(async () => ({
      status: "failed" as const,
      code: "attachment_open_failed",
      message: "The attachment could not be opened.",
      diagnostic: {
        source: "electron" as const,
        rawCode: "ENOENT",
        rawMessage: "the selected attachment no longer exists",
      },
    }));
    render(
      <UserMessageAttachments
        attachments={[{ name: "brief.pdf", path: "/tmp/brief.pdf", kind: "file" }]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "打开文件 brief.pdf" }));

    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "attachment_open_failed",
    );
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("the selected attachment no longer exists");
  });
});
