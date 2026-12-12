import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MinuteVersionResource } from "../../../local-backend/meeting";
import { MinuteEditDrawer } from "./MinuteEditDrawer";

afterEach(cleanup);

describe("MinuteEditDrawer", () => {
  it("uses the restricted Main Composer without rendering another preview", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(
      <MinuteEditDrawer
        file={version()}
        modelId="deepseek/deepseek-v4-pro"
        models={[{
          displayName: "DeepSeek V4 Pro",
          modelId: "deepseek/deepseek-v4-pro",
          modelProvider: "catalyst",
          providerDisplayName: "DeepSeek",
          providerId: "deepseek",
        }]}
        onCancel={vi.fn()}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByRole("complementary", { name: "AI 修改会议纪要" })).toBeVisible();
    expect(screen.getByText("minutes.docx")).toBeVisible();
    expect(screen.getByText("将保留当前版本，并生成一个新版本。")).toBeVisible();
    expect(screen.getAllByRole("textbox", { name: "修改要求" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: /当前模型/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /思考深度/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: "添加内容" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "技能" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("权限模式")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("运行上下文")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "会议文件预览" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("修改要求"), {
      target: { value: "把行动项放到最前面" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
      modelId: "deepseek/deepseek-v4-pro",
      prompt: "把行动项放到最前面",
      reasoningEffort: "high",
    }));
  });

  it("closes on Escape", () => {
    const onCancel = vi.fn();
    render(
      <MinuteEditDrawer
        file={version()}
        modelId="deepseek/deepseek-v4-pro"
        models={[]}
        onCancel={onCancel}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    fireEvent.keyDown(
      screen.getByRole("complementary", { name: "AI 修改会议纪要" }),
      { key: "Escape" },
    );
    expect(onCancel).toHaveBeenCalledOnce();
  });
});

function version(): MinuteVersionResource {
  return {
    byteSize: 10,
    createdAtMs: 1,
    exportPath: "/trusted/minutes.docx",
    fileId: "a".repeat(32),
    kind: "minutes",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    minuteKind: "detailed",
    modifiedAtMs: 2,
    name: "minutes.docx",
    parentVersionId: null,
    previewPath: "/trusted/minutes.docx",
    versionId: "b".repeat(32),
  };
}
