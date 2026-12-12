// Core regression: job action availability and UI recovery after rejected actions.
// Fixture owner/isolation: this file owns DOM/action promises and cleans rendered views.
// Trigger: changes to meeting job presentation or action dispatch.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/meeting/minutes/MeetingJobStatus.test.tsx
// Does not prove Backend authorization, real Desktop or native platform behavior.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MeetingJobResource } from "../../../local-backend/meeting";
import type { AppFailure } from "../../../local-backend/app-failure";
import { MeetingJobStatus } from "./MeetingJobStatus";

afterEach(cleanup);

describe("MeetingJobStatus", () => {
  it.each([
    ["highQualityTranscript", "running", "高质量逐字稿生成中"],
    ["minutes", "running", "会议纪要生成中"],
    ["minutes", "waitingForUser", "需要你的处理"],
    ["minutes", "stopped", "生成已停止"],
    ["minutes", "failed", "生成失败"],
  ] as const)("shows only the approved %s/%s business state", (stage, state, label) => {
    render(
      <MeetingJobStatus
        allowedActions={[]}
        job={job({ stage, state })}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByText(label, { selector: "strong" })).toBeVisible();
    expect(screen.queryByText(/detailed|derived|delivered/)).not.toBeInTheDocument();
  });

  it("continues retained work directly or with optional instructions", () => {
    const onContinue = vi.fn();
    const onReply = vi.fn();
    render(
      <MeetingJobStatus
        allowedActions={["continueJob", "replyJob", "abandonJob"]}
        job={job({ state: "interrupted" })}
        onAbandon={vi.fn()}
        onContinue={onContinue}
        onReply={onReply}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("生成已中断");
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(onContinue).toHaveBeenCalledOnce();

    fireEvent.change(screen.getByLabelText("补充继续要求"), {
      target: { value: "只补充行动项，不修改其他内容" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送要求并继续" }));
    expect(onReply).toHaveBeenCalledWith("只补充行动项，不修改其他内容");
  });

  it("shows only the workflow-authorized controls", () => {
    const onStop = vi.fn();
    const view = render(
      <MeetingJobStatus
        allowedActions={["stopJob"]}
        job={job()}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={onStop}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(onStop).toHaveBeenCalledOnce();

    view.rerender(
      <MeetingJobStatus
        allowedActions={["abandonJob"]}
        job={job({ state: "waitingForUser" })}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={onStop}
      />,
    );
    expect(screen.queryByRole("button", { name: "停止" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "放弃任务" })).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("shows the retained failure reason for an interrupted historical job", () => {
    render(
      <MeetingJobStatus
        allowedActions={["continueJob"]}
        job={job({ state: "interrupted", errorCode: "runtime_interrupted" })}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByRole("alert")).toHaveAttribute("data-error-code", "runtime_interrupted");
    expect(screen.getByText("会议生成失败")).toBeVisible();
  });

  it("contains rejected stop, continue, and reply promises at the UI event boundary", async () => {
    const rejected = vi.fn(async () => { throw new Error("controller already owns this failure"); });
    const view = render(
      <MeetingJobStatus
        allowedActions={["stopJob"]}
        job={job()}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn(rejected)}
      />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "停止" })); });

    view.rerender(
      <MeetingJobStatus
        allowedActions={["continueJob", "replyJob"]}
        job={job({ state: "interrupted" })}
        onAbandon={vi.fn()}
        onContinue={vi.fn(rejected)}
        onReply={vi.fn(rejected)}
        onStop={vi.fn()}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "继续" }));
      fireEvent.change(screen.getByLabelText("补充继续要求"), {
        target: { value: "继续处理" },
      });
      fireEvent.click(screen.getByRole("button", { name: "发送要求并继续" }));
    });
    expect(rejected).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "继续" })).toBeEnabled();
    expect(screen.getByLabelText("补充继续要求")).toBeEnabled();
  });

  it("shows stopping progress and keeps continue unavailable", () => {
    render(
      <MeetingJobStatus
        allowedActions={["stopJob", "continueJob"]}
        job={job()}
        mutating
        stopping
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "正在停止…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "继续" })).toBeDisabled();
  });

  it.each([
    ["meeting_stop_unconfirmed", "停止结果暂未确认，后台仍在处理中。"],
    ["meeting_abandon_unconfirmed", "放弃结果暂未确认，后台仍在处理中。"],
  ])("shows exact unconfirmed operation copy for %s", (errorCode, copy) => {
    const operationFailure: AppFailure = {
      status: 409,
      code: errorCode,
      message: copy,
      action: "Wait for the authoritative meeting update before retrying.",
      retryable: true,
      diagnostic: {
        source: "local-core",
        rawCode: "MEETING_RESULT_UNCONFIRMED",
        rawMessage: "the durable job owner has not acknowledged the command",
        rawAction: null,
      },
    };
    render(
      <MeetingJobStatus
        allowedActions={["stopJob"]}
        job={job()}
        operationFailure={operationFailure}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(copy);
    expect(screen.getByRole("alert")).toHaveAttribute("data-error-code", errorCode);
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("the durable job owner has not acknowledged the command");
  });

  it("renders a failed job code as a copyable failure snapshot", () => {
    render(
      <MeetingJobStatus
        allowedActions={[]}
        job={job({ errorCode: "meeting_transcript_invalid", state: "failed" })}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "meeting_transcript_invalid",
    );
    expect(screen.getByRole("alert"))
      .toHaveTextContent("正式文件尚未替换，请补齐输出或修正来源后重试。");
  });

  it("identifies an unavailable transcription runtime", () => {
    render(
      <MeetingJobStatus
        allowedActions={[]}
        job={job({ errorCode: "meeting_transcription_unavailable", state: "failed" })}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByRole("alert"))
      .toHaveTextContent("会议转写服务暂时不可用。");
  });

  it("warns that abandoning deletes only this job workspace", async () => {
    const onAbandon = vi.fn(async () => undefined);
    render(
      <MeetingJobStatus
        allowedActions={["continueJob", "replyJob", "abandonJob"]}
        job={job({ state: "interrupted" })}
        onAbandon={onAbandon}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "放弃任务" }));

    const dialog = screen.getByRole("alertdialog", { name: "放弃本次生成" });
    expect(dialog).toHaveTextContent("本次任务的临时文件");
    expect(dialog).toHaveTextContent("不可恢复");
    expect(dialog).toHaveTextContent("已经正式保存的会议文件不会删除");
    expect(onAbandon).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "确认放弃" }));
    await waitFor(() => expect(onAbandon).toHaveBeenCalledOnce());
  });

  it("does not render a reply box for runtime interaction waiting", () => {
    render(
      <MeetingJobStatus
        allowedActions={["rename", "abandonJob"]}
        job={job({
          state: "waitingForUser",
        })}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText("补充生成要求")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByText("停止")).not.toBeInTheDocument();
    expect(screen.getByText("放弃任务")).toBeInTheDocument();
  });

  it("continues stopped transcription without inventing supplemental input", () => {
    render(
      <MeetingJobStatus
        allowedActions={["continueJob", "abandonJob"]}
        job={job({
          stage: "highQualityTranscript",
          state: "stopped",
          turnIds: [],
        })}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText("补充继续要求")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "继续" })).toBeVisible();
  });

  it("does not render continuation input for interrupted jobs without a turn", () => {
    render(
      <MeetingJobStatus
        allowedActions={["continueJob", "abandonJob"]}
        job={job({ state: "interrupted", turnIds: [] })}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText("继续")).toBeInTheDocument();
  });

  it("shows invalid outputs as a terminal generation failure", () => {
    render(
      <MeetingJobStatus
        allowedActions={["generateMinutes"]}
        job={job({
          errorCode: "meeting_outputs_invalid",
          state: "failed",
        })}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByText("生成失败")).toBeInTheDocument();
    expect(screen.queryByText("补充生成要求")).not.toBeInTheDocument();
  });

  it("explains that a failed AI edit preserves the original", () => {
    render(
      <MeetingJobStatus
        allowedActions={[]}
        job={job({ kind: "aiEdit", state: "failed", errorCode: "turn_failed" })}
        onAbandon={vi.fn()}
        onContinue={vi.fn()}
        onReply={vi.fn()}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByText(/原纪要仍然保留/)).toBeVisible();
  });
});

function job(
  overrides: Partial<MeetingJobResource> = {},
): MeetingJobResource {
  return {
    createdAtMs: 1,
    errorCode: null,
    jobId: "b".repeat(32),
    kind: "initialMinutes",
    modelId: "deepseek/deepseek-v4-pro",
    reasoningEffort: "xhigh",
    stage: "minutes",
    state: "running",
    threadId: "thread-1",
    turnIds: ["turn-1"],
    updatedAtMs: 2,
    ...overrides,
  };
}
