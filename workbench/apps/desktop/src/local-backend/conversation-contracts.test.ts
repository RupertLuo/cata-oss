import { describe, expect, it } from "vitest";

import {
  decodeThreadResource,
  decodeTurnStartResource,
} from "./conversation-contracts";
import type {
  ThreadResource,
  TurnStartResource,
} from "./contracts/conversation";

describe("conversation resource contracts", () => {
  it("decodes an ordinary thread independently of any product source", () => {
    const thread = {
      id: "thread-1",
      name: null,
      preview: "任务失败后将重试",
      ephemeral: false,
      modelProvider: "catalyst",
      reasoningEffort: "xhigh",
      cwd: "/workspace",
      updatedAt: 1_754_000_020,
      recencyAt: 1_754_000_010,
      threadSource: "catalyst:standard",
      turns: [{
        id: "turn-1",
        state: "failed",
        errorMessage: "断开连接",
        items: [{
          id: "error-1",
          kind: "error",
          state: "completed",
          text: "连接中断",
          willRetry: true,
          terminalInteractionCount: 0,
        }],
      }],
    } satisfies ThreadResource;

    expect(decodeThreadResource(thread)).toEqual(thread);
  });

  it("decodes a generic turn start whose input echo is optional", () => {
    const started = {
      clientRequestId: "request-1",
      threadId: "thread-1",
      turnId: "turn-1",
      presentation: { visibleSkills: [], selectedSkills: [] },
    } satisfies TurnStartResource;

    expect(decodeTurnStartResource(started)).toEqual(started);
  });

  it("allows runtime item IDs to repeat across different turns", () => {
    const item = {
      id: "item-1",
      kind: "agentMessage" as const,
      state: "completed" as const,
      text: "完成",
      terminalInteractionCount: 0,
    };
    const thread = {
      id: "thread-1",
      name: null,
      preview: "历史任务",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/workspace",
      turns: [
        { id: "turn-1", state: "completed" as const, items: [item] },
        { id: "turn-2", state: "completed" as const, items: [item] },
      ],
    } satisfies ThreadResource;

    expect(decodeThreadResource(thread)).toEqual(thread);
  });

  it("still rejects duplicate item IDs within one turn", () => {
    const item = {
      id: "item-1",
      kind: "agentMessage" as const,
      state: "completed" as const,
      text: "完成",
      terminalInteractionCount: 0,
    };
    const thread = {
      id: "thread-1",
      name: null,
      preview: "历史任务",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/workspace",
      turns: [{
        id: "turn-1",
        state: "completed" as const,
        items: [item, item],
      }],
    } satisfies ThreadResource;

    expect(() => decodeThreadResource(thread)).toThrow();
  });
});
