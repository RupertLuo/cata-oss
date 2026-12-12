// Boundary: shared Composer home adaptations.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TurnAttachment } from "../../local-backend/contracts";
import { attachmentLeafCount, Composer } from "./Composer";

afterEach(cleanup);

function file(index: number): TurnAttachment {
  return {
    kind: "file",
    name: `file-${index}.md`,
    path: `/tmp/file-${index}.md`,
  };
}

describe("Composer Home adaptations", () => {
  it("owns a restorable prompt and exposes a leading control", async () => {
    const onPromptChange = vi.fn();
    const onSend = vi.fn(async () => undefined);
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        initialPrompt="保留草稿"
        leadingControl={<button type="button">历史对话</button>}
        onPrewarm={vi.fn()}
        onPromptChange={onPromptChange}
        onSend={onSend}
      />,
    );

    const input = screen.getByRole("textbox", { name: "发送消息" });
    expect(input).toHaveValue("保留草稿");
    expect(screen.getByRole("button", { name: "历史对话" })).toBeVisible();
    fireEvent.change(input, { target: { value: "更新后的草稿" } });
    await waitFor(() => expect(onPromptChange).toHaveBeenLastCalledWith("更新后的草稿"));

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    await waitFor(() => expect(onPromptChange).toHaveBeenLastCalledWith(""));
  });

  it("restores the prompt and attachments when a Home send fails", async () => {
    const onSend = vi.fn(async () => {
      throw new Error("send_failed");
    });
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        initialPrompt="不能丢失"
        maximumAttachmentLeaves={22}
        onPickAttachments={vi.fn(async () => [file(1)])}
        onPrewarm={vi.fn()}
        onSend={onSend}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件" }));
    expect(await screen.findByTitle("file-1.md")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(screen.getByRole("textbox", { name: "发送消息" })).toHaveValue("不能丢失");
    expect(screen.getByTitle("file-1.md")).toBeVisible();
  });

  it("accepts 22 leaves and explicitly rejects a 23rd Home attachment", async () => {
    const onSend = vi.fn(async () => undefined);
    const batches = [
      Array.from({ length: 22 }, (_, index) => file(index)),
      [file(22)],
    ];
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        maximumAttachmentLeaves={22}
        onPickAttachments={vi.fn(async () => batches.shift() ?? [])}
        onPrewarm={vi.fn()}
        onSend={onSend}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件" }));
    expect(await screen.findByTitle("file-21.md")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件" }));
    // Import progress is its own live region, so wait for the rejection copy itself.
    expect(await screen.findByText(
      "精选首页每轮最多添加 22 个附件文件；系统还会加入 10 个精选数据文件。",
    )).toBeVisible();
    expect(screen.queryByTitle("file-22.md")).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "发送消息" }), {
      target: { value: "分析这些文件" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    const submitted = onSend.mock.calls[0] as unknown as unknown[];
    expect(submitted[2] as TurnAttachment[]).toHaveLength(22);
  });

  it("counts directory children as leaves and keeps the ordinary default at 32", () => {
    const directory: TurnAttachment = {
      entryKind: "directory",
      files: [file(1), file(2), file(3)],
      kind: "file",
      name: "research",
      path: "/tmp/research",
    };

    expect(attachmentLeafCount([directory, file(4)])).toBe(4);
    expect(attachmentLeafCount(Array.from({ length: 32 }, (_, index) => file(index)))).toBe(32);
  });

  it("uses the generic 32-leaf limit for an ordinary task", async () => {
    const batches = [
      Array.from({ length: 32 }, (_, index) => file(index)),
      [file(32)],
    ];
    render(
      <Composer
        capabilities={[]}
        disabled={false}
        focusRevision={0}
        onPickAttachments={vi.fn(async () => batches.shift() ?? [])}
        onPrewarm={vi.fn()}
        onSend={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件" }));
    expect(await screen.findByTitle("file-31.md")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件" }));

    expect(await screen.findByText(
      "每轮最多添加 32 个附件文件。",
    )).toBeVisible();
    expect(screen.queryByTitle("file-32.md")).not.toBeInTheDocument();
  });
});
