import type {
  InteractionListResource,
  InteractionResponse,
  ReasoningEffort,
  ThreadDisplayMetadata,
  ThreadForkRequest,
  ThreadHistoryPageResource,
  ThreadListQuery,
  ThreadMetadataListResource,
  ThreadResource,
  ThreadRollbackRequest,
  ThreadStartRequest,
  ThreadSummaryListResource,
  TurnStartRequest,
  TurnStartResource,
  TurnSteerRequest,
} from "../contracts/conversation";
import {
  decodeThreadHistoryPageResource,
  decodeThreadResource,
  decodeThreadSummaryListResource,
} from "../conversation-contracts";
import { LocalApiError } from "../local-api-error";
import type { LocalApiTransport } from "./local-api-transport";

export interface ConversationClient {
  listThreads(query?: ThreadListQuery): Promise<ThreadSummaryListResource>;
  listThreadMetadata(threadIds: string[]): Promise<ThreadMetadataListResource>;
  startThread(
    request: ThreadStartRequest,
    requestId: string,
  ): Promise<ThreadResource>;
  readThread(threadId: string): Promise<ThreadResource>;
  readThreadHistory(
    threadId: string,
    cursor?: string,
  ): Promise<ThreadHistoryPageResource>;
  resumeThread(threadId: string, requestId: string): Promise<ThreadResource>;
  renameThread(threadId: string, name: string, requestId: string): Promise<void>;
  updateThreadModel(
    threadId: string,
    model: string,
    reasoningEffort: ReasoningEffort,
    requestId: string,
  ): Promise<ThreadResource>;
  updateThreadReasoningEffort(
    threadId: string,
    reasoningEffort: ReasoningEffort,
    requestId: string,
  ): Promise<ThreadResource>;
  setThreadPinned(
    threadId: string,
    pinned: boolean,
    requestId: string,
  ): Promise<ThreadDisplayMetadata>;
  archiveThread(threadId: string, requestId: string): Promise<void>;
  unarchiveThread(threadId: string, requestId: string): Promise<ThreadResource>;
  forkThread(
    threadId: string,
    request: ThreadForkRequest,
    requestId: string,
  ): Promise<ThreadResource>;
  rollbackThread(
    threadId: string,
    request: ThreadRollbackRequest,
    requestId: string,
  ): Promise<ThreadResource>;
  compactThread(threadId: string, requestId: string): Promise<void>;
  deleteThread(threadId: string, requestId: string): Promise<void>;
  startTurn(
    threadId: string,
    request: TurnStartRequest,
    requestId: string,
  ): Promise<TurnStartResource>;
  steerTurn(
    threadId: string,
    turnId: string,
    request: TurnSteerRequest,
    requestId: string,
  ): Promise<void>;
  interruptTurn(
    threadId: string,
    turnId: string,
    requestId: string,
  ): Promise<void>;
  listInteractions(): Promise<InteractionListResource>;
  respondToInteraction(
    interactionId: string,
    response: InteractionResponse,
    requestId: string,
  ): Promise<void>;
}

export function createConversationClient(
  transport: LocalApiTransport,
): ConversationClient {
  const { mutation, request } = transport;
  return {
    listThreads: (query = {}) => request(
      `/v1/threads${queryString(query)}`,
      {},
      decodeThreadSummaryListResource,
    ),
    listThreadMetadata: (threadIds) =>
      request("/v1/thread-metadata/list", {
        method: "POST",
        body: JSON.stringify({ threadIds }),
      }),
    startThread: (body, requestId) =>
      mutation("/v1/threads", "POST", requestId, body),
    readThread: (threadId) => request(
      `/v1/threads/${segment(threadId)}`,
      {},
      (value) => matchingThread(decodeThreadResource(value), threadId),
    ),
    readThreadHistory: (threadId, cursor) => readThreadHistory(request, threadId, cursor),
    resumeThread: (threadId, requestId) =>
      mutation(`/v1/threads/${segment(threadId)}/resume`, "POST", requestId),
    renameThread: async (threadId, name, requestId) => {
      await mutation(
        `/v1/threads/${segment(threadId)}/name`,
        "POST",
        requestId,
        { name },
      );
    },
    updateThreadModel: (threadId, model, reasoningEffort, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/model`,
        "POST",
        requestId,
        { model, reasoningEffort },
      ),
    updateThreadReasoningEffort: (threadId, reasoningEffort, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/reasoning-effort`,
        "POST",
        requestId,
        { reasoningEffort },
      ),
    setThreadPinned: (threadId, pinned, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/pin`,
        "POST",
        requestId,
        { pinned },
      ),
    archiveThread: async (threadId, requestId) => {
      await mutation(
        `/v1/threads/${segment(threadId)}/archive`,
        "POST",
        requestId,
      );
    },
    unarchiveThread: (threadId, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/unarchive`,
        "POST",
        requestId,
      ),
    forkThread: (threadId, body, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/fork`,
        "POST",
        requestId,
        body,
      ),
    rollbackThread: (threadId, body, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/rollback`,
        "POST",
        requestId,
        body,
      ),
    compactThread: async (threadId, requestId) => {
      await mutation(
        `/v1/threads/${segment(threadId)}/compact`,
        "POST",
        requestId,
      );
    },
    deleteThread: async (threadId, requestId) => {
      await mutation(`/v1/threads/${segment(threadId)}`, "DELETE", requestId);
    },
    startTurn: (threadId, body, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/turns`,
        "POST",
        requestId,
        body,
      ),
    steerTurn: async (threadId, turnId, body, requestId) => {
      await mutation(
        `/v1/threads/${segment(threadId)}/turns/${segment(turnId)}/steer`,
        "POST",
        requestId,
        body,
      );
    },
    interruptTurn: async (threadId, turnId, requestId) => {
      await mutation(
        `/v1/threads/${segment(threadId)}/turns/${segment(turnId)}/interrupt`,
        "POST",
        requestId,
      );
    },
    listInteractions: () => request("/v1/interactions"),
    respondToInteraction: async (interactionId, body, requestId) => {
      await mutation(
        `/v1/interactions/${segment(interactionId)}/respond`,
        "POST",
        requestId,
        body,
      );
    },
  };
}

function readThreadHistory(
  request: LocalApiTransport["request"],
  threadId: string,
  cursor?: string,
): Promise<ThreadHistoryPageResource> {
  const params = new URLSearchParams({ representation: "history.v1", limit: "50" });
  if (cursor !== undefined) params.set("cursor", cursor);
  return request(
    `/v1/threads/${segment(threadId)}?${params.toString()}`,
    {},
    (value) => {
      const page = decodeThreadHistoryPageResource(value);
      matchingThread(page.thread, threadId);
      return page;
    },
  );
}

function matchingThread(thread: ThreadResource, requestedId: string): ThreadResource {
  if (thread.id !== requestedId) throw LocalApiError.contract();
  return thread;
}

function queryString(query: ThreadListQuery): string {
  const params = new URLSearchParams();
  params.set("representation", "summary.v1");
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.archived !== undefined) {
    params.set("archived", String(query.archived));
  }
  const value = params.toString();
  return value ? `?${value}` : "";
}

function segment(value: string): string {
  return encodeURIComponent(value);
}
