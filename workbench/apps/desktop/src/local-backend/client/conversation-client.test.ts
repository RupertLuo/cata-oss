import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "./bootstrap";
import type { ThreadResource } from "../contracts/conversation";
import { createConversationClient } from "./conversation-client";
import { createLocalApiTransport, type FetchLike } from "./local-api-transport";

const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: "private-capability-token",
} satisfies TcpLocalBackendBootstrap;

describe("ConversationClient", () => {
  it("uses the exact thread query and management routes", async () => {
    const fetch = vi.fn<FetchLike>(async () => jsonResponse({
      representation: "summary.v1",
      data: [],
      nextCursor: null,
    }));
    const client = createClient(fetch);

    await client.listThreads({ cursor: "cursor-1", limit: 25, archived: true });
    await client.listThreadMetadata(["thread/1"]);
    await client.renameThread("thread/1", "Named", "rename-1");
    await client.updateThreadModel("thread/1", "openai/gpt-5", "xhigh", "model-1");
    await client.updateThreadReasoningEffort("thread/1", "xhigh", "effort-1");
    await client.setThreadPinned("thread/1", true, "pin-1");
    await client.archiveThread("thread/1", "archive-1");
    await client.unarchiveThread("thread/1", "unarchive-1");
    await client.forkThread("thread/1", {}, "fork-1");
    await client.rollbackThread("thread/1", { numTurns: 1 }, "rollback-1");

    expect(calls(fetch)).toEqual([
      ["GET", "/v1/threads?representation=summary.v1&cursor=cursor-1&limit=25&archived=true", null, undefined],
      ["POST", "/v1/thread-metadata/list", null, { threadIds: ["thread/1"] }],
      ["POST", "/v1/threads/thread%2F1/name", "rename-1", { name: "Named" }],
      ["POST", "/v1/threads/thread%2F1/model", "model-1", {
        model: "openai/gpt-5",
        reasoningEffort: "xhigh",
      }],
      ["POST", "/v1/threads/thread%2F1/reasoning-effort", "effort-1", {
        reasoningEffort: "xhigh",
      }],
      ["POST", "/v1/threads/thread%2F1/pin", "pin-1", { pinned: true }],
      ["POST", "/v1/threads/thread%2F1/archive", "archive-1", undefined],
      ["POST", "/v1/threads/thread%2F1/unarchive", "unarchive-1", undefined],
      ["POST", "/v1/threads/thread%2F1/fork", "fork-1", {}],
      ["POST", "/v1/threads/thread%2F1/rollback", "rollback-1", { numTurns: 1 }],
    ]);
  });

  it("strictly decodes summary.v1 and normalizes a legacy full list", async () => {
    const summary = {
      id: "thread-1",
      name: null,
      preview: "summary",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/workspace",
    };
    const fetch = vi.fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse({
        representation: "summary.v1",
        data: [summary],
        nextCursor: "cursor-2",
      }))
      .mockResolvedValueOnce(jsonResponse({
        data: [{ ...summary, turns: [] }],
        nextCursor: null,
      }));
    const client = createClient(fetch);

    await expect(client.listThreads()).resolves.toEqual({
      representation: "summary.v1",
      data: [summary],
      nextCursor: "cursor-2",
    });
    await expect(client.listThreads()).resolves.toEqual({
      representation: "summary.v1",
      data: [summary],
      nextCursor: null,
    });
  });

  it("rejects summary payloads that contain full-thread fields", async () => {
    const fetch = vi.fn<FetchLike>(async () => jsonResponse({
      representation: "summary.v1",
      data: [{
        id: "thread-1",
        name: null,
        preview: "summary",
        ephemeral: false,
        modelProvider: "catalyst",
        cwd: "/workspace",
        turns: [],
      }],
      nextCursor: null,
    }));

    await expect(createClient(fetch).listThreads()).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
  });

  it("reads history.v1 pages and normalizes the legacy full Thread resource", async () => {
    const thread = {
      id: "thread/1",
      name: null,
      preview: "history",
      ephemeral: false,
      modelProvider: "catalyst",
      cwd: "/workspace",
      turns: [],
    };
    const fetch = vi.fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse({
        representation: "history.v1",
        thread,
        nextCursor: "opaque cursor",
        activeTurnId: null,
      }))
      .mockResolvedValueOnce(jsonResponse(thread));
    const client = createClient(fetch);

    await expect(client.readThreadHistory("thread/1")).resolves.toMatchObject({
      representation: "history.v1",
      nextCursor: "opaque cursor",
    });
    await expect(client.readThread("thread/1")).resolves.toEqual(thread);
    expect(calls(fetch).map((call) => call[1])).toEqual([
      "/v1/threads/thread%2F1?representation=history.v1&limit=50",
      "/v1/threads/thread%2F1",
    ]);
  });

  it("reads control characters in content through history, legacy, and summary responses", async () => {
    // PDF extraction and command output can contain NUL; JSON preserves it.
    const text = "before\0after\n\t\u001b[31m中文\u001b[0m";
    const thread = {
      id: "thread-1", name: text, preview: text, ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace",
      turns: [{
        id: "turn-1", state: "completed", errorMessage: text,
        items: [{
          id: "item-1", kind: "commandExecution", state: "completed",
          text, command: text, output: text, inputSummary: text, errorMessage: text,
          reasoningSummary: [text], reasoningContent: [text], progressMessages: [text],
          webSearchQueries: [text], webSearchPattern: text,
          details: [{ label: text, value: text }],
          fileChanges: [{ path: "/workspace/file.txt", kind: "update", diff: text }],
        }],
      }],
    } satisfies ThreadResource;
    const page = { representation: "history.v1", thread, nextCursor: null, activeTurnId: null };
    const { turns: _turns, ...summary } = thread;
    const summaries = { representation: "summary.v1", data: [summary], nextCursor: null };
    const fetch = vi.fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse(page))
      .mockResolvedValueOnce(jsonResponse(thread))
      .mockResolvedValueOnce(jsonResponse(summaries));
    const client = createClient(fetch);

    await expect(client.readThreadHistory(thread.id)).resolves.toEqual(page);
    await expect(client.readThread(thread.id)).resolves.toEqual(thread);
    await expect(client.listThreads()).resolves.toEqual(summaries);
  });

  it("still rejects invalid structure, identities, paths, types, and text limits", async () => {
    const item = { id: "item-1", kind: "commandExecution", state: "completed", output: "ok" };
    const thread = {
      id: "thread-1", name: null, preview: "", ephemeral: false,
      modelProvider: "catalyst", cwd: "/workspace",
      turns: [{ id: "turn-1", state: "completed", items: [item] }],
    };
    const invalidItems = [
      { id: "item\0bad" }, { kind: "bad" }, { state: "bad" }, { unknown: true },
      { cwd: "/bad\0path" }, { savedPath: "/bad\0path" },
      { toolName: "bad\0tool" }, { webSearchUrl: "https://example.com/\0" },
      { output: 42 }, { output: "x".repeat(1_000_001) },
      { reasoningContent: [null] },
      { fileChanges: [{ path: "/bad\0path", kind: "update", diff: "ok" }] },
    ];
    for (const invalid of [
      { ...thread, cwd: "/bad\0path" },
      ...invalidItems.map((patch) => ({
        ...thread, turns: [{ ...thread.turns[0], items: [{ ...item, ...patch }] }],
      })),
    ]) {
      const client = createClient(async () => jsonResponse({
        representation: "history.v1", thread: invalid, nextCursor: null, activeTurnId: null,
      }));
      await expect(client.readThreadHistory(thread.id)).rejects.toMatchObject({
        code: "response_contract_invalid",
      });
    }
    const client = createClient(async () => jsonResponse({
      representation: "history.v1", thread, nextCursor: "cursor\0bad", activeTurnId: null,
    }));
    await expect(client.readThreadHistory(thread.id)).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
  });

  it.each(["readThread", "readThreadHistory"] as const)(
    "rejects a foreign thread id from %s",
    async (method) => {
      const foreign = {
        id: "thread-foreign",
        name: null,
        preview: "foreign",
        ephemeral: false,
        modelProvider: "catalyst",
        cwd: "/workspace",
        turns: [],
      };
      const body = method === "readThread"
        ? foreign
        : {
            representation: "history.v1",
            thread: foreign,
            nextCursor: null,
            activeTurnId: null,
          };
      const client = createClient(vi.fn<FetchLike>(async () => jsonResponse(body)));

      await expect(client[method]("thread-requested")).rejects.toMatchObject({
        code: "response_contract_invalid",
      });
    },
  );

  it("preserves exact turn and interaction payloads with stable request IDs", async () => {
    const fetch = vi.fn<FetchLike>(async () => jsonResponse({}));
    const client = createClient(fetch);
    const turn = {
      prompt: "private prompt",
      approvalPolicy: "onRequest" as const,
      approvalsReviewer: "autoReview" as const,
      sandbox: "workspaceWrite" as const,
      explicitSkills: [{ id: "skill-1", version: "1.2.3" }],
      externalCapabilities: [],
    };

    await client.startTurn("thread/1", turn, "turn-start-1");
    await client.steerTurn(
      "thread/1",
      "turn/1",
      { prompt: "updated input" },
      "turn-steer-1",
    );
    await client.interruptTurn("thread/1", "turn/1", "turn-interrupt-1");
    await client.respondToInteraction(
      "interaction/1",
      { type: "approval", decision: "decline" },
      "interaction-response-1",
    );

    expect(calls(fetch)).toEqual([
      ["POST", "/v1/threads/thread%2F1/turns", "turn-start-1", turn],
      [
        "POST",
        "/v1/threads/thread%2F1/turns/turn%2F1/steer",
        "turn-steer-1",
        { prompt: "updated input" },
      ],
      [
        "POST",
        "/v1/threads/thread%2F1/turns/turn%2F1/interrupt",
        "turn-interrupt-1",
        undefined,
      ],
      [
        "POST",
        "/v1/interactions/interaction%2F1/respond",
        "interaction-response-1",
        { type: "approval", decision: "decline" },
      ],
    ]);
  });
});

function createClient(fetch: FetchLike) {
  return createConversationClient(createLocalApiTransport(bootstrap, {
    fetch,
    origin: "http://127.0.0.1:1420",
  }));
}

function calls(fetch: ReturnType<typeof vi.fn<FetchLike>>) {
  return fetch.mock.calls.map(([url, init]) => [
    init?.method ?? "GET",
    new URL(String(url)).pathname + new URL(String(url)).search,
    new Headers(init?.headers).get("x-catalyst-request-id"),
    init?.body ? JSON.parse(String(init.body)) : undefined,
  ]);
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}
