import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../../local-backend/local-api-error";
import type { ReadyModelSelection } from "../../../state/workbench-store";
import { MeetingGenerationForm } from "./MeetingGenerationForm";

afterEach(cleanup);

const models: ReadyModelSelection[] = [{
  displayName: "DeepSeek V4 Pro",
  modelId: "deepseek/deepseek-v4-pro",
  modelProvider: "catalyst",
  providerDisplayName: "DeepSeek",
  providerId: "deepseek",
}];

describe("MeetingGenerationForm", () => {
  it("disables generation when the workflow rejects it", () => {
    const onGenerate = vi.fn();
    render(
      <MeetingGenerationForm
        canGenerate={false}
        modelId="deepseek/deepseek-v4-pro"
        models={models}
        onGenerate={onGenerate}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "生成会议纪要" })).toBeDisabled();
    expect(onGenerate).not.toHaveBeenCalled();
  });

  it("shows the exact generation diagnostic in one contextual notice", async () => {
    const onGenerate = vi.fn(async () => {
      throw new LocalApiError(503, {
        code: "meeting_generation_unavailable",
        message: "The selected model worker is unavailable.",
        action: "Reconnect the model provider and retry.",
        diagnostic: {
          source: "runtime",
          rawCode: "MODEL_WORKER_OFFLINE",
          rawMessage: "provider worker refused the generation job",
          rawAction: null,
        },
      });
    });
    render(
      <MeetingGenerationForm
        modelId="deepseek/deepseek-v4-pro"
        models={models}
        onGenerate={onGenerate}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "生成会议纪要" }));

    await waitFor(() => expect(screen.getByRole("alert"))
      .toHaveAttribute("data-error-code", "meeting_generation_unavailable"));
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("provider worker refused the generation job");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("defaults to detailed, supports multiple selections, and keeps at least one", async () => {
    const onGenerate = vi.fn(async () => undefined);
    render(
      <MeetingGenerationForm
        modelId="deepseek/deepseek-v4-pro"
        models={models}
        onGenerate={onGenerate}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
      />,
    );

    const detailed = screen.getByRole("checkbox", { name: /详细版/ });
    const brief = screen.getByRole("checkbox", { name: /精简版/ });
    expect(detailed).toHaveAttribute("data-catalyst-checkbox");
    expect(detailed).toBeChecked();
    expect(brief).not.toBeChecked();
    expect(screen.getByText("支持多选，至少选择一种；最终只交付所选版本")).toBeVisible();

    fireEvent.click(brief);
    fireEvent.click(detailed);
    expect(brief).toBeChecked();
    expect(detailed).not.toBeChecked();
    fireEvent.click(brief);
    expect(brief).toBeChecked();

    const prompt = screen.getByLabelText("补充要求（可选）");
    expect(prompt).toHaveAttribute("data-catalyst-textarea");
    fireEvent.change(prompt, {
      target: { value: "突出待办与负责人" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成会议纪要" }));

    await waitFor(() => expect(onGenerate).toHaveBeenCalledWith({
      modelId: "deepseek/deepseek-v4-pro",
      outputs: ["brief"],
      prompt: "突出待办与负责人",
      reasoningEffort: "high",
    }));
  });

  it("disables generated kinds and defaults to the first missing kind", async () => {
    const onGenerate = vi.fn(async () => undefined);
    const onCancel = vi.fn();
    render(
      <MeetingGenerationForm
        generatedKinds={["detailed"]}
        modelId="deepseek/deepseek-v4-pro"
        models={models}
        onCancel={onCancel}
        onGenerate={onGenerate}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("详细版")).toBeChecked();
    expect(screen.getByLabelText("详细版")).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("已生成")).toBeVisible();
    expect(screen.getByLabelText("精简版")).toBeChecked();
    expect(screen.getByLabelText("脱敏版")).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "返回文件列表" }));
    expect(onCancel).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "生成会议纪要" }));
    await waitFor(() => expect(onGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ outputs: ["brief"] }),
    ));
  });
});
