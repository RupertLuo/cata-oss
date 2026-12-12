import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  PendingInteraction,
  ThreadResource,
} from "../../../local-backend/contracts";
import type { MeetingJobResource } from "../../../local-backend/meeting";
import { MeetingJobTimeline } from "./MeetingJobTimeline";

afterEach(cleanup);

describe("MeetingJobTimeline", () => {
  it("reuses the standard Agent timeline for only the current Job", () => {
    render(
      <MeetingJobTimeline
        interactions={[
          interaction("interaction-current", "turn-current", "确认负责人"),
          interaction("interaction-other", "turn-other", "其他任务问题"),
        ]}
        job={job()}
        onRespond={vi.fn()}
        showReasoning
        thread={thread()}
      />,
    );

    expect(screen.getByText("正在整理逐字稿")).toBeVisible();
    expect(screen.queryByText("隐藏的生成要求")).not.toBeInTheDocument();
    expect(screen.queryByText("内部推理")).not.toBeInTheDocument();
    expect(screen.queryByText("find input")).not.toBeInTheDocument();
    expect(screen.queryByText("read_file")).not.toBeInTheDocument();
    expect(screen.queryByText("资料路径")).not.toBeInTheDocument();
    expect(screen.queryByText("其他任务输出")).not.toBeInTheDocument();
    expect(screen.getByText("确认负责人")).toBeVisible();
    expect(screen.getByText("本次处理未完成，部分操作可能已经执行。")).toBeVisible();
    expect(screen.queryByText("需要重新生成文档")).not.toBeInTheDocument();
    expect(screen.queryByText("其他任务问题")).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/发送消息/)).not.toBeInTheDocument();
  });

  it("keeps native running feedback and the current interaction when technical items are hidden", () => {
    const currentThread = thread();
    currentThread.turns[0] = {
      id: "turn-current",
      items: [{
        id: "reasoning-current",
        kind: "reasoning",
        state: "streaming",
        text: "不应展示的内部过程",
      }],
      startedAt: Math.floor(Date.now() / 1_000),
      state: "inProgress",
    };

    render(
      <MeetingJobTimeline
        interactions={[
          interaction("interaction-current", "turn-current", "确认负责人"),
          interaction("interaction-other", "turn-other", "其他任务问题"),
        ]}
        job={job()}
        onRespond={vi.fn()}
        showReasoning
        thread={currentThread}
      />,
    );

    expect(screen.getByRole("region", { name: "工作过程" }))
      .toHaveTextContent("等待你回答");
    expect(screen.getByText("确认负责人")).toBeVisible();
    expect(screen.queryByText("不应展示的内部过程")).not.toBeInTheDocument();
    expect(screen.queryByText("其他任务问题")).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/发送消息/)).not.toBeInTheDocument();
  });

  it("renders candidate files as text while preserving web links", () => {
    const currentThread = thread();
    currentThread.turns[0]!.items = [{
      id: "agent-links",
      kind: "agentMessage",
      state: "completed",
      text: [
        "候选文件：[result.docx](meeting-runs/job-1/output/result.docx)",
        "参考：[官方说明](https://example.com/meeting)",
      ].join("\n"),
    }];

    render(
      <MeetingJobTimeline
        interactions={[]}
        job={job()}
        onRespond={vi.fn()}
        showReasoning
        thread={currentThread}
      />,
    );

    expect(screen.getByText(/result\.docx（候选文件）/)).toBeVisible();
    expect(screen.queryByRole("link", { name: "result.docx" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "官方说明" })).toHaveAttribute(
      "href",
      "https://example.com/meeting",
    );
    expect(screen.queryByRole("region", { name: /本轮产物/ })).not.toBeInTheDocument();
  });
});

function job(): MeetingJobResource {
  return {
    createdAtMs: 1,
    errorCode: null,
    jobId: "job-1",
    kind: "initialMinutes",
    modelId: "gpt-5.4",
    reasoningEffort: "high",
    stage: "minutes",
    state: "waitingForUser",
    threadId: "thread-meeting",
    turnIds: ["turn-current"],
    updatedAtMs: 2,
  };
}

function thread(): ThreadResource {
  return {
    cwd: "/meeting",
    ephemeral: true,
    id: "thread-meeting",
    modelProvider: "catalyst",
    name: null,
    preview: "",
    turns: [
      {
        id: "turn-current",
        items: [
          {
            id: "user-current",
            kind: "userMessage",
            state: "completed",
            text: "隐藏的生成要求",
          },
          {
            id: "reasoning-current",
            kind: "reasoning",
            state: "completed",
            text: "内部推理",
          },
          {
            id: "command-current",
            kind: "commandExecution",
            state: "completed",
            command: "find input",
          },
          {
            id: "tool-current",
            kind: "mcpToolCall",
            state: "completed",
            toolName: "read_file",
          },
          {
            id: "search-current",
            kind: "webSearch",
            state: "completed",
            webSearchQueries: ["资料路径"],
          },
          {
            id: "agent-current",
            kind: "agentMessage",
            state: "streaming",
            text: "正在整理逐字稿",
          },
          {
            id: "error-current",
            kind: "error",
            state: "completed",
            errorMessage: "需要重新生成文档",
          },
        ],
        state: "inProgress",
      },
      {
        id: "turn-other",
        items: [{
          id: "agent-other",
          kind: "agentMessage",
          state: "completed",
          text: "其他任务输出",
        }],
        state: "completed",
      },
    ],
  };
}

function interaction(
  id: string,
  turnId: string,
  question: string,
): PendingInteraction {
  return {
    expiresAtMs: Date.now() + 60_000,
    id,
    kind: "userInput",
    questions: [{
      header: "确认",
      id: `${id}-question`,
      isOther: false,
      isSecret: false,
      question,
    }],
    threadId: "thread-meeting",
    turnId,
  };
}
