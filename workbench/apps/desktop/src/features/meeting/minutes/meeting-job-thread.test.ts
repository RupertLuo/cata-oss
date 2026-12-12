import { describe, expect, it } from "vitest";

import type { ThreadResource } from "../../../local-backend/contracts";
import { projectMeetingJobThread } from "./meeting-job-thread";

describe("projectMeetingJobThread", () => {
  it("keeps only user-facing Agent output from current Job Turns without mutating Runtime state", () => {
    const thread = meetingThread();
    const original = structuredClone(thread);

    const projected = projectMeetingJobThread(
      thread,
      ["turn-current", "turn-continue"],
    );

    expect(projected?.turns.map((turn) => turn.id))
      .toEqual(["turn-current", "turn-continue"]);
    expect(projected?.turns.flatMap((turn) => turn.items)
      .map((item) => item.kind)).toEqual(["agentMessage", "error", "agentMessage"]);
    expect(projected?.turns.flatMap((turn) => turn.items)
      .map((item) => item.text ?? item.errorMessage))
      .toEqual(["第一阶段", "需要重新生成文档", "第二阶段"]);
    expect(thread).toEqual(original);
    expect(thread.turns[0]?.items.some((item) => item.kind === "userMessage")).toBe(true);
  });

  it("returns undefined when the hidden Thread is not loaded", () => {
    expect(projectMeetingJobThread(undefined, ["turn-current"])).toBeUndefined();
  });

  it("presents local file links as candidates without mutating Runtime history", () => {
    const thread = meetingThread();
    const original = structuredClone(thread);
    thread.turns[0]!.items[5] = {
      id: "agent-links",
      kind: "agentMessage",
      state: "completed",
      text: [
        "候选文件：[result.docx](meeting-runs/job-1/output/result.docx)",
        "绝对候选：[draft.md](/private/work/meeting-runs/job-1/draft.md)",
        "参考：[官方说明](https://example.com/meeting)",
      ].join("\n"),
    };
    const runtimeSnapshot = structuredClone(thread);

    const projected = projectMeetingJobThread(thread, ["turn-current"]);

    const text = projected?.turns[0]?.items[0]?.text;
    expect(text).toContain("result.docx（候选文件）");
    expect(text).toContain("draft.md（候选文件）");
    expect(text).not.toContain("](meeting-runs/");
    expect(text).not.toContain("](/private/");
    expect(text).toContain("[官方说明](https://example.com/meeting)");
    expect(thread).toEqual(runtimeSnapshot);
    expect(original.turns[0]?.items[5]?.text).toBe("第一阶段");
  });
});

function meetingThread(): ThreadResource {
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
          { id: "user-1", kind: "userMessage", state: "completed", text: "隐藏要求" },
          { id: "reasoning-1", kind: "reasoning", state: "completed", text: "内部推理" },
          {
            id: "command-1",
            kind: "commandExecution",
            state: "completed",
            command: "find input",
          },
          {
            id: "tool-1",
            kind: "mcpToolCall",
            state: "completed",
            toolName: "read_file",
          },
          {
            id: "search-1",
            kind: "webSearch",
            state: "completed",
            webSearchQueries: ["资料路径"],
          },
          { id: "agent-1", kind: "agentMessage", state: "completed", text: "第一阶段" },
          {
            id: "error-1",
            kind: "error",
            state: "completed",
            errorMessage: "需要重新生成文档",
          },
        ],
        state: "completed",
      },
      {
        id: "turn-other-job",
        items: [
          { id: "agent-other", kind: "agentMessage", state: "completed", text: "其他任务" },
        ],
        state: "completed",
      },
      {
        id: "turn-continue",
        items: [
          { id: "user-2", kind: "userMessage", state: "completed", text: "继续工作" },
          { id: "agent-2", kind: "agentMessage", state: "streaming", text: "第二阶段" },
        ],
        state: "inProgress",
      },
    ],
  };
}
