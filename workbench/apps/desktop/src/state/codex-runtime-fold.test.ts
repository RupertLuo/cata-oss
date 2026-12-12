import { describe, expect, it } from "vitest";

import type { ThreadResource } from "../local-backend/contracts";
import {
  COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER,
  foldChatNotification,
  isRawChatNotificationMethod,
  MAX_COMMAND_EXECUTION_TEXT_CODE_UNITS,
  MAX_MCP_PROGRESS_MESSAGE_LENGTH,
  MAX_MCP_PROGRESS_MESSAGES,
} from "./codex-runtime-fold";

function seed(): Record<string, ThreadResource> {
  return {
    t1: {
      id: "t1",
      name: null,
      preview: "",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/w",
      turns: [],
    },
  };
}

function must(
  value: Record<string, ThreadResource> | null,
): Record<string, ThreadResource> {
  expect(value).not.toBeNull();
  return value as Record<string, ThreadResource>;
}

function seedItem(
  kind: "commandExecution" | "fileChange" | "mcpToolCall",
): Record<string, ThreadResource> {
  const threads = seed();
  threads.t1.turns = [
    {
      id: "turn1",
      state: "inProgress",
      items: [{ id: "item1", kind, state: "streaming" }],
    },
  ];
  return threads;
}

function oversizedCommandText(prefix: string): string {
  // The content budget ends between the two UTF-16 code units of this emoji.
  const content = `${prefix}${"x".repeat(
    MAX_COMMAND_EXECUTION_TEXT_CODE_UNITS -
      COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER.length -
      prefix.length -
      1,
  )}`;
  return `${content}🦀${"x".repeat(20)}`;
}

function expectBoundedCommandTexts(values: (string | undefined)[]): void {
  for (const value of values) {
    expect(value?.length).toBeLessThanOrEqual(
      MAX_COMMAND_EXECUTION_TEXT_CODE_UNITS,
    );
    expect(value?.endsWith(COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER)).toBe(
      true,
    );
    expect(value?.split(COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER)).toHaveLength(
      2,
    );
    expect(value?.includes("🦀")).toBe(false);
    expect(
      value?.charCodeAt(
        (value?.length ?? 0) -
          COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER.length -
          1,
      ),
    ).toBe("x".charCodeAt(0));
  }
}

describe("isRawChatNotificationMethod", () => {
  it("matches the raw Agent Runtime chat notification allow-list", () => {
    expect(isRawChatNotificationMethod("turn/started")).toBe(true);
    expect(isRawChatNotificationMethod("turn/futureMethod")).toBe(true);
    expect(isRawChatNotificationMethod("item/agentMessage/delta")).toBe(true);
    expect(isRawChatNotificationMethod("error")).toBe(true);
    expect(isRawChatNotificationMethod("thread.updated")).toBe(false);
    expect(isRawChatNotificationMethod("account.updated")).toBe(false);
  });
});

describe("foldChatNotification", () => {
  it("returns null when the thread has not been seeded", () => {
    expect(
      foldChatNotification(seed(), "turn/started", {
        threadId: "missing",
        turn: { id: "x", status: "inProgress" },
      }),
    ).toBeNull();
  });

  it("does not mutate the input threads map", () => {
    const before = seed();
    foldChatNotification(before, "turn/started", {
      threadId: "t1",
      turn: { id: "turn1", status: "inProgress", items: [] },
    });
    expect(before.t1.turns).toHaveLength(0);
  });

  it("deduplicates a raw turn seed by item id and keeps the last authoritative item", () => {
    const next = must(
      foldChatNotification(seed(), "turn/completed", {
        threadId: "t1",
        turn: {
          id: "turn1",
          status: "completed",
          items: [
            { id: "m1", type: "agentMessage", text: "stale" },
            { id: "m1", type: "agentMessage", text: "final" },
          ],
        },
      }),
    );

    expect(next.t1.turns[0].items).toHaveLength(1);
    expect(next.t1.turns[0].items[0]).toMatchObject({
      id: "m1",
      state: "completed",
      text: "final",
    });
  });

  it("folds a full agent-message turn incrementally", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    expect(s.t1.turns).toHaveLength(1);
    expect(s.t1.turns[0].state).toBe("inProgress");

    s = must(
      foldChatNotification(s, "item/started", {
        threadId: "t1",
        turnId: "turn1",
        item: { id: "m1", type: "agentMessage", text: "" },
      }),
    );
    expect(s.t1.turns[0].items[0].kind).toBe("agentMessage");
    expect(s.t1.turns[0].items[0].state).toBe("streaming");

    s = must(
      foldChatNotification(s, "item/agentMessage/delta", {
        threadId: "t1",
        turnId: "turn1",
        itemId: "m1",
        delta: "hello",
      }),
    );
    s = must(
      foldChatNotification(s, "item/agentMessage/delta", {
        threadId: "t1",
        turnId: "turn1",
        itemId: "m1",
        delta: " world",
      }),
    );
    expect(s.t1.turns[0].items[0].text).toBe("hello world");

    s = must(
      foldChatNotification(s, "item/completed", {
        threadId: "t1",
        turnId: "turn1",
        item: { id: "m1", type: "agentMessage", text: "hello world" },
      }),
    );
    expect(s.t1.turns[0].items[0].state).toBe("completed");
    expect(s.t1.turns[0].items).toHaveLength(1); // superseded, not duplicated

    s = must(
      foldChatNotification(s, "turn/completed", {
        threadId: "t1",
        turn: { id: "turn1", status: "completed" },
      }),
    );
    expect(s.t1.turns[0].state).toBe("completed");
  });

  it("supersedes a stranded streaming assistant item when a replacement stream starts", () => {
    let s = must(
      foldChatNotification(seed(), "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "item/started", {
        threadId: "t1",
        turnId: "turn1",
        item: { id: "assistant-attempt-1", type: "agentMessage", text: "" },
      }),
    );
    s = must(
      foldChatNotification(s, "item/agentMessage/delta", {
        threadId: "t1",
        turnId: "turn1",
        itemId: "assistant-attempt-1",
        delta: "同一份完整回答",
      }),
    );
    s = must(
      foldChatNotification(s, "item/started", {
        threadId: "t1",
        turnId: "turn1",
        item: { id: "assistant-attempt-2", type: "agentMessage", text: "" },
      }),
    );
    s = must(
      foldChatNotification(s, "item/agentMessage/delta", {
        threadId: "t1",
        turnId: "turn1",
        itemId: "assistant-attempt-2",
        delta: "同一份完整回答",
      }),
    );
    s = must(
      foldChatNotification(s, "item/started", {
        threadId: "t1",
        turnId: "turn1",
        item: { id: "assistant-attempt-3", type: "agentMessage", text: "" },
      }),
    );
    s = must(
      foldChatNotification(s, "item/agentMessage/delta", {
        threadId: "t1",
        turnId: "turn1",
        itemId: "assistant-attempt-3",
        delta: "同一份完整回答",
      }),
    );

    expect(s.t1.turns[0].items).toHaveLength(1);
    expect(s.t1.turns[0].items[0]).toMatchObject({
      id: "assistant-attempt-3",
      kind: "agentMessage",
      state: "streaming",
      text: "同一份完整回答",
    });
  });

  it("supersedes a stranded streaming assistant item when completion arrives under a new id", () => {
    let s = must(
      foldChatNotification(seed(), "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "item/started", {
        threadId: "t1",
        turnId: "turn1",
        item: { id: "assistant-stream", type: "agentMessage", text: "" },
      }),
    );
    s = must(
      foldChatNotification(s, "item/agentMessage/delta", {
        threadId: "t1",
        turnId: "turn1",
        itemId: "assistant-stream",
        delta: "最终回答",
      }),
    );
    s = must(
      foldChatNotification(s, "item/completed", {
        threadId: "t1",
        turnId: "turn1",
        item: { id: "assistant-final", type: "agentMessage", text: "最终回答" },
      }),
    );

    expect(s.t1.turns[0].items).toHaveLength(1);
    expect(s.t1.turns[0].items[0]).toMatchObject({
      id: "assistant-final",
      kind: "agentMessage",
      state: "completed",
      text: "最终回答",
    });
  });

  it("accumulates reasoning deltas by index", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "item/started", {
        threadId: "t1",
        turnId: "turn1",
        item: { id: "r1", type: "reasoning", summary: [], content: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "item/reasoning/summaryTextDelta", {
        threadId: "t1",
        turnId: "turn1",
        itemId: "r1",
        delta: "think",
        summaryIndex: 0,
      }),
    );
    expect(s.t1.turns[0].items[0].reasoningSummary?.[0]).toBe("think");
  });

  it.each([
    ["null changes", null],
    ["non-array changes", {}],
    ["null change", [null]],
    ["non-object change", ["change"]],
    ["invalid path", [{ path: null, kind: { type: "add" }, diff: "+one" }]],
    ["invalid diff", [{ path: "one.txt", kind: { type: "add" }, diff: null }]],
    ["invalid kind", [{ path: "one.txt", kind: null, diff: "+one" }]],
    [
      "invalid kind type",
      [{ path: "one.txt", kind: { type: 1 }, diff: "+one" }],
    ],
    [
      "invalid move path",
      [
        {
          path: "one.txt",
          kind: { type: "update", movePath: 1 },
          diff: "+one",
        },
      ],
    ],
  ])(
    "leaves malformed file patches unapplied without throwing: %s",
    (_label, changes) => {
      const threads = seedItem("fileChange");
      expect(() =>
        foldChatNotification(threads, "item/fileChange/patchUpdated", {
          threadId: "t1",
          turnId: "turn1",
          itemId: "item1",
          changes,
        }),
      ).not.toThrow();
      expect(
        foldChatNotification(threads, "item/fileChange/patchUpdated", {
          threadId: "t1",
          turnId: "turn1",
          itemId: "item1",
          changes,
        }),
      ).toBeNull();
    },
  );

  it("applies a valid file patch", () => {
    const result = must(
      foldChatNotification(
        seedItem("fileChange"),
        "item/fileChange/patchUpdated",
        {
          threadId: "t1",
          turnId: "turn1",
          itemId: "item1",
          changes: [
            {
              path: "one.txt",
              kind: { type: "update", movePath: "two.txt" },
              diff: "+one",
            },
          ],
        },
      ),
    );
    expect(result.t1.turns[0].items[0].fileChanges).toEqual([
      {
        path: "one.txt",
        kind: "update",
        diff: "+one",
        movePath: "two.txt",
      },
    ]);
  });

  it("bounds MCP progress while retaining the latest useful messages", () => {
    let threads = seedItem("mcpToolCall");
    for (let index = 0; index <= MAX_MCP_PROGRESS_MESSAGES; index += 1) {
      threads = must(
        foldChatNotification(threads, "item/mcpToolCall/progress", {
          threadId: "t1",
          turnId: "turn1",
          itemId: "item1",
          message:
            index === MAX_MCP_PROGRESS_MESSAGES
              ? `latest-${"x".repeat(MAX_MCP_PROGRESS_MESSAGE_LENGTH)}`
              : `message-${index}`,
        }),
      );
    }
    const messages = threads.t1.turns[0].items[0].progressMessages ?? [];
    expect(messages).toHaveLength(MAX_MCP_PROGRESS_MESSAGES);
    expect(messages[0]).toBe("message-1");
    expect(messages.at(-1)?.startsWith("latest-")).toBe(true);
    expect(
      messages.every(
        (message) => message.length <= MAX_MCP_PROGRESS_MESSAGE_LENGTH,
      ),
    ).toBe(true);
  });

  it("caps live command output without splitting a surrogate pair or duplicating its marker", () => {
    expect(MAX_COMMAND_EXECUTION_TEXT_CODE_UNITS).toBe(1_000_000);
    const prefix = "x".repeat(
      MAX_COMMAND_EXECUTION_TEXT_CODE_UNITS -
        COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER.length -
        1,
    );
    let threads = must(
      foldChatNotification(
        seedItem("commandExecution"),
        "item/commandExecution/outputDelta",
        {
          threadId: "t1",
          turnId: "turn1",
          itemId: "item1",
          delta: `${prefix}🦀${"x".repeat(20)}`,
        },
      ),
    );

    const firstOutput = threads.t1.turns[0].items[0].output ?? "";
    expect(firstOutput.startsWith(prefix)).toBe(true);
    expectBoundedCommandTexts([firstOutput]);
    expect(firstOutput).toHaveLength(MAX_COMMAND_EXECUTION_TEXT_CODE_UNITS - 1);
    expect(firstOutput.charCodeAt(prefix.length - 1)).toBe("x".charCodeAt(0));

    const afterTerminalDelta = foldChatNotification(
      threads,
      "item/commandExecution/outputDelta",
      {
        threadId: "t1",
        turnId: "turn1",
        itemId: "item1",
        delta: "must not add a second marker",
      },
    );
    expect(afterTerminalDelta).toBeNull();
    const output = threads.t1.turns[0].items[0].output ?? "";
    expect(Object.is(output, firstOutput)).toBe(true);
    expect(output.split(COMMAND_EXECUTION_TEXT_TRUNCATION_MARKER)).toHaveLength(
      2,
    );
  });

  it("caps completed command fields to the renderer limit", () => {
    const command = oversizedCommandText("command-");
    const output = oversizedCommandText("output-");
    const threads = must(
      foldChatNotification(seedItem("commandExecution"), "item/completed", {
        threadId: "t1",
        turnId: "turn1",
        item: {
          id: "item1",
          type: "commandExecution",
          command,
          aggregatedOutput: output,
          status: "completed",
        },
      }),
    );

    const completed = threads.t1.turns[0].items[0];
    expectBoundedCommandTexts([
      completed.command,
      completed.inputSummary,
      completed.output,
    ]);
  });

  it.each(["item/started", "turn/completed"] as const)(
    "caps command fields on the raw %s item path",
    (method) => {
      const item = {
        id: "command1",
        type: "commandExecution",
        command: oversizedCommandText("command-"),
        aggregatedOutput: oversizedCommandText("output-"),
        status: "completed",
      };
      const threads =
        method === "item/started"
          ? must(
              foldChatNotification(
                must(
                  foldChatNotification(seed(), "turn/started", {
                    threadId: "t1",
                    turn: { id: "turn1", status: "inProgress", items: [] },
                  }),
                ),
                method,
                { threadId: "t1", turnId: "turn1", item },
              ),
            )
          : must(
              foldChatNotification(seed(), method, {
                threadId: "t1",
                turn: { id: "turn1", status: "completed", items: [item] },
              }),
            );

      const command = threads.t1.turns[0].items[0];
      expectBoundedCommandTexts([
        command.command,
        command.inputSummary,
        command.output,
      ]);
    },
  );

  it("appends a terminal error item and fails the running turn", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: false,
        error: { message: "boom" },
      }),
    );
    const turn = s.t1.turns[0];
    expect(turn.state).toBe("failed");
    const err = turn.items.find((i) => i.kind === "error");
    expect(err?.errorMessage).toBe("boom");
    expect(err?.willRetry).toBe(false);
  });

  it("keeps the turn running for a retryable error", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: true,
        error: { message: "transient" },
      }),
    );
    expect(s.t1.turns[0].state).toBe("inProgress");
    expect(
      s.t1.turns[0].items.some(
        (i) => i.kind === "error" && i.willRetry === true,
      ),
    ).toBe(true);
  });

  it("collapses a retry sequence onto one row instead of stacking a wall of them", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    let firstRowId: string | undefined;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      s = must(
        foldChatNotification(s, "error", {
          threadId: "t1",
          turnId: "turn1",
          willRetry: true,
          error: { message: `Reconnecting... ${attempt}/5` },
        }),
      );
      firstRowId ??= s.t1.turns[0].items.find((i) => i.kind === "error")?.id;
    }

    const errors = s.t1.turns[0].items.filter((i) => i.kind === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].errorMessage).toBe("Reconnecting... 5/5");
    // Stable id across attempts, so React updates the counter in place rather than remounting the
    // row. Asserted as unchanged rather than as a literal — the seq counter is module-global and
    // its value depends on how many errors earlier tests folded.
    expect(errors[0].id).toBe(firstRowId);
  });

  it("drops the reconnect notice once the stream proves it recovered", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: true,
        error: { message: "Reconnecting... 1/5" },
      }),
    );
    expect(s.t1.turns[0].items.some((i) => i.kind === "error")).toBe(true);

    // Any successful notification on the turn is the proof.
    s = must(
      foldChatNotification(s, "item/started", {
        threadId: "t1",
        turnId: "turn1",
        item: { id: "m1", type: "agentMessage", text: "" },
      }),
    );
    expect(s.t1.turns[0].items.some((i) => i.kind === "error")).toBe(false);
    expect(s.t1.turns[0].items.map((i) => i.id)).toEqual(["m1"]);
  });

  it("drops partial agent text before retrying a disconnected stream", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "item/started", {
        threadId: "t1",
        turnId: "turn1",
        item: { id: "failed-attempt", type: "agentMessage", text: "" },
      }),
    );
    s = must(
      foldChatNotification(s, "item/agentMessage/delta", {
        threadId: "t1",
        turnId: "turn1",
        itemId: "failed-attempt",
        delta: "partial answer",
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: true,
        error: { message: "Reconnecting... 1/5" },
      }),
    );

    expect(s.t1.turns[0].items.map((i) => i.kind)).toEqual(["error"]);
  });

  it("keeps the terminal error when the retries run out, in place of the last attempt", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: true,
        error: { message: "Reconnecting... 5/5" },
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: false,
        error: { message: "stream disconnected before completion" },
      }),
    );

    const errors = s.t1.turns[0].items.filter((i) => i.kind === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].willRetry).toBe(false);
    expect(errors[0].errorMessage).toBe(
      "stream disconnected before completion",
    );
    expect(s.t1.turns[0].state).toBe("failed");
  });

  it("clears a stranded reconnect notice when the turn settles", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: true,
        error: { message: "Reconnecting... 2/5" },
      }),
    );
    s = must(
      foldChatNotification(s, "turn/completed", {
        threadId: "t1",
        turn: { id: "turn1", status: "completed" },
      }),
    );

    expect(s.t1.turns[0].items.some((i) => i.kind === "error")).toBe(false);
    expect(s.t1.turns[0].state).toBe("completed");
  });

  it("carries the structured failure code and drops the free-text details", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          codexErrorInfo: {
            responseStreamDisconnected: { httpStatusCode: 502 },
          },
          // Renders raw upstream text — must not reach the item.
          additionalDetails:
            "stream disconnected: error sending request for url (https://relay.example/v1/responses)",
        },
      }),
    );
    const err = s.t1.turns[0].items.find((i) => i.kind === "error");
    expect(err?.errorKind).toBe("responseStreamDisconnected");
    expect(err?.errorStatusCode).toBe(502);
    expect(JSON.stringify(err)).not.toContain("relay.example");
  });

  it("reads the payload-free codexErrorInfo variants, which arrive as a bare string", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: false,
        error: { message: "boom", codexErrorInfo: "usageLimitExceeded" },
      }),
    );
    const err = s.t1.turns[0].items.find((i) => i.kind === "error");
    expect(err?.errorKind).toBe("usageLimitExceeded");
    expect(err?.errorStatusCode).toBeUndefined();
  });

  it("presents deterministic Cata protocol failures as update errors instead of network errors", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: false,
        error: {
          message:
            "Transport error: network error: CATALYST_DIRECT_RESPONSES_PROTOCOL_INVALID: response protocol error: SSE event type is not supported.",
          codexErrorInfo: "badRequest",
        },
      }),
    );

    const err = s.t1.turns[0].items.find((i) => i.kind === "error");
    expect(err?.errorMessage).toBe(
      "模型服务返回了当前版本暂不支持的数据格式。请更新 Cata 后重试；若已是最新版，请导出诊断包。",
    );
    expect(err?.diagnosticCode).toBe(
      "CATALYST_DIRECT_RESPONSES_PROTOCOL_INVALID",
    );
    expect(err?.willRetry).toBe(false);
  });

  it("leaves the failure code off when the notification carries no codexErrorInfo", () => {
    let s = seed();
    s = must(
      foldChatNotification(s, "turn/started", {
        threadId: "t1",
        turn: { id: "turn1", status: "inProgress", items: [] },
      }),
    );
    s = must(
      foldChatNotification(s, "error", {
        threadId: "t1",
        turnId: "turn1",
        willRetry: false,
        error: { message: "boom" },
      }),
    );
    const err = s.t1.turns[0].items.find((i) => i.kind === "error");
    expect(err?.errorKind).toBeUndefined();
    expect(err?.errorStatusCode).toBeUndefined();
  });

  it("ignores a global error with no turn", () => {
    const s = seed();
    expect(
      foldChatNotification(s, "error", {
        threadId: "t1",
        willRetry: false,
        error: { message: "x" },
      }),
    ).toBeNull();
  });
});
