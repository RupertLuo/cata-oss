import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "../client/bootstrap";
import {
  createLocalApiClient,
  LocalApiError,
  type FetchLike,
} from "../local-api-client";
import {
  decodeMeetingDetailResource,
  decodeMeetingListResource,
  decodeMeetingLiveTranscriptPageResource,
  MeetingContractError,
} from "./contracts";

const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: "private-capability-token",
} satisfies TcpLocalBackendBootstrap;

const summary = {
  meetingId: "a".repeat(32),
  title: "产品例会",
  kind: "imported",
  lifecycle: "ended",
  createdAtMs: 1_000,
  updatedAtMs: 2_000,
  endedAtMs: 1_900,
  sourceCount: 2,
  recordingCount: 1,
  activeJob: null,
  workflow: {
    primary: "saveFailed",
    errorCode: "live_recording_archive_failed",
    allowedActions: ["rename", "retryLiveSave", "trash"],
    blocksNewLive: false,
  },
} as const;

const detail = {
  meetingId: summary.meetingId,
  title: summary.title,
  kind: summary.kind,
  lifecycle: summary.lifecycle,
  createdAtMs: summary.createdAtMs,
  updatedAtMs: summary.updatedAtMs,
  sourcesConfirmed: true,
  sourcesFrozen: true,
  sources: [{
    sourceId: "f".repeat(32),
    segmentId: null,
    role: "liveDraftTranscript",
    mediaType: "transcript",
    originalName: "现场逐字稿.md",
    byteSize: 64,
    sortOrder: 1,
  }],
  segments: [],
  transcript: null,
  recordings: [],
  minuteVersions: [],
  live: null,
  activeJob: {
    jobId: "e".repeat(32),
    kind: "initialMinutes",
    stage: "minutes",
    state: "stopped",
    modelId: "gpt-5.4",
    reasoningEffort: "high",
    threadId: "thread-1",
    turnIds: ["turn-1"],
    createdAtMs: 1_500,
    updatedAtMs: 1_800,
    errorCode: "user_stopped",
  },
  workflow: summary.workflow,
} as const;

describe("Meeting Local API client", () => {
  it("does not expose legacy live draft or meeting interaction mutations", () => {
    const client = createLocalApiClient(bootstrap, {
      fetch: vi.fn<FetchLike>(),
      origin: "http://127.0.0.1:1420",
    });

    expect("retryLiveDraft" in client.meeting).toBe(false);
    expect("respondToInteraction" in client.meeting).toBe(false);
  });

  it("reads bounded live transcript history with an opaque cursor", async () => {
    const page = {
      sessionId: "session-history",
      state: "completed",
      data: [{
        sequence: 100,
        startMs: 1_000,
        endMs: 2_000,
        speaker: "SPK0",
        text: "分页逐字稿",
      }],
      nextCursor: "next-page",
    } as const;
    const fetch = vi.fn<FetchLike>(async () => jsonResponse(page));
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    });

    await expect(client.meeting.liveTranscript(summary.meetingId, "page-one", 50))
      .resolves.toEqual(page);
    expect(String(fetch.mock.calls[0]?.[0])).toContain(
      `/v1/meetings/${summary.meetingId}/live-transcript?limit=50&cursor=page-one`,
    );
    expect(() => decodeMeetingLiveTranscriptPageResource({
      ...page,
      data: [{ ...page.data[0], endMs: 999 }],
    })).toThrow(MeetingContractError);
  });

  it("uses the exact authenticated routes and camelCase mutation bodies", async () => {
    const fetch = vi.fn<FetchLike>(async (input) => {
      const path = new URL(String(input)).pathname;
      return jsonResponse(path === "/v1/meetings" ? { data: [summary] } : detail);
    });
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    });

    const list = await client.meeting.list("产品 & 复盘", false);
    expect(list.data[0]?.workflow.blocksNewLive).toBe(false);
    await client.meeting.detail(summary.meetingId);
    await client.meeting.import({
      title: "产品例会",
      sources: [{ path: "/tmp/part-1.wav", originalName: "第一段.wav" }],
    }, "meeting-import-1");
    await client.meeting.confirmSources(summary.meetingId, {
      sources: [{
        sourceId: "b".repeat(32),
        segmentId: "c".repeat(32),
        role: "segmentMaterial",
        mediaType: "audio",
        sortOrder: 0,
      }],
    }, "meeting-sources-1");
    await client.meeting.addSources(summary.meetingId, {
      sources: [{ path: "/tmp/agenda.pdf", originalName: "议程.pdf" }],
    }, "meeting-sources-add-1");
    await client.meeting.removeSource(
      summary.meetingId,
      "f".repeat(32),
      "meeting-source-remove-1",
    );
    await client.meeting.rename(
      summary.meetingId,
      { title: "新版名称" },
      "meeting-rename-1",
    );
    await client.meeting.retryLiveSave(summary.meetingId, "meeting-live-retry-1");
    await client.meeting.generate(summary.meetingId, {
      outputs: ["detailed", "brief"],
      prompt: "突出行动项",
      modelId: "gpt-5.4",
      reasoningEffort: "high",
    }, "meeting-generate-1");
    await client.meeting.editMinutes(
      summary.meetingId,
      "d".repeat(32),
      {
        prompt: "补充风险",
        modelId: "gpt-5.4",
        reasoningEffort: "high",
      },
      "meeting-edit-1",
    );
    await client.meeting.stopJob(
      summary.meetingId,
      "e".repeat(32),
      "meeting-stop-1",
    );
    await client.meeting.replyJob(
      summary.meetingId,
      "e".repeat(32),
      "补充负责人和截止日期",
      "meeting-reply-1",
    );
    await client.meeting.abandonJob(
      summary.meetingId,
      "e".repeat(32),
      "meeting-abandon-1",
    );
    await client.meeting.permanentlyDelete(summary.meetingId, "meeting-delete-1");

    expect(fetch.mock.calls.map(([input, init]) => ({
      path: `${new URL(String(input)).pathname}${new URL(String(input)).search}`,
      method: init?.method ?? "GET",
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
      body: init?.body ?? null,
    }))).toEqual([
      {
        path: "/v1/meetings?query=%E4%BA%A7%E5%93%81+%26+%E5%A4%8D%E7%9B%98&trash=false",
        method: "GET",
        requestId: null,
        body: null,
      },
      {
        path: `/v1/meetings/${summary.meetingId}`,
        method: "GET",
        requestId: null,
        body: null,
      },
      {
        path: "/v1/meetings/import",
        method: "POST",
        requestId: "meeting-import-1",
        body: JSON.stringify({
          title: "产品例会",
          sources: [{ path: "/tmp/part-1.wav", originalName: "第一段.wav" }],
        }),
      },
      {
        path: `/v1/meetings/${summary.meetingId}/sources`,
        method: "PUT",
        requestId: "meeting-sources-1",
        body: JSON.stringify({
          sources: [{
            sourceId: "b".repeat(32),
            segmentId: "c".repeat(32),
            role: "segmentMaterial",
            mediaType: "audio",
            sortOrder: 0,
          }],
        }),
      },
      {
        path: `/v1/meetings/${summary.meetingId}/sources`,
        method: "POST",
        requestId: "meeting-sources-add-1",
        body: JSON.stringify({
          sources: [{ path: "/tmp/agenda.pdf", originalName: "议程.pdf" }],
        }),
      },
      {
        path: `/v1/meetings/${summary.meetingId}/sources/${"f".repeat(32)}`,
        method: "DELETE",
        requestId: "meeting-source-remove-1",
        body: null,
      },
      {
        path: `/v1/meetings/${summary.meetingId}/rename`,
        method: "POST",
        requestId: "meeting-rename-1",
        body: JSON.stringify({ title: "新版名称" }),
      },
      {
        path: `/v1/meetings/${summary.meetingId}/live/retry-save`,
        method: "POST",
        requestId: "meeting-live-retry-1",
        body: null,
      },
      {
        path: `/v1/meetings/${summary.meetingId}/generate`,
        method: "POST",
        requestId: "meeting-generate-1",
        body: JSON.stringify({
          outputs: ["detailed", "brief"],
          prompt: "突出行动项",
          modelId: "gpt-5.4",
          reasoningEffort: "high",
        }),
      },
      {
        path: `/v1/meetings/${summary.meetingId}/minutes/${"d".repeat(32)}/edit`,
        method: "POST",
        requestId: "meeting-edit-1",
        body: JSON.stringify({
          prompt: "补充风险",
          modelId: "gpt-5.4",
          reasoningEffort: "high",
        }),
      },
      {
        path: `/v1/meetings/${summary.meetingId}/jobs/${"e".repeat(32)}/stop`,
        method: "POST",
        requestId: "meeting-stop-1",
        body: null,
      },
      {
        path: `/v1/meetings/${summary.meetingId}/jobs/${"e".repeat(32)}/reply`,
        method: "POST",
        requestId: "meeting-reply-1",
        body: JSON.stringify({ response: "补充负责人和截止日期" }),
      },
      {
        path: `/v1/meetings/${summary.meetingId}/jobs/${"e".repeat(32)}/abandon`,
        method: "POST",
        requestId: "meeting-abandon-1",
        body: null,
      },
      {
        path: `/v1/meetings/${summary.meetingId}`,
        method: "DELETE",
        requestId: "meeting-delete-1",
        body: null,
      },
    ]);
  });

  it("rejects malformed Meeting resources without exposing their contents", async () => {
    const fetch = vi.fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse({ data: [summary] }))
      .mockResolvedValueOnce(jsonResponse({
        ...detail,
        privateWorkspacePath: "/private/meeting-workspace",
      }));
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    });

    const listed = await client.meeting.list("", false);
    expect(listed.data[0]).toMatchObject(summary);
    expect(listed.data[0]?.workflow.failure).toMatchObject({
      code: "live_recording_archive_failed",
      message: "The meeting operation failed.",
      occurredAtMs: summary.updatedAtMs,
    });
    const error = await client.meeting.detail(summary.meetingId)
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(LocalApiError);
    expect(error).toMatchObject({ code: "response_contract_invalid" });
    expect(String(error)).not.toContain("meeting-workspace");
  });

  it("strictly requires source freeze and job thread identity fields", () => {
    expect(decodeMeetingDetailResource(detail).sources[0]?.role)
      .toBe("liveDraftTranscript");
    for (const invalid of [
      omit(detail, "sourcesFrozen"),
      { ...detail, unexpectedSourcesFrozen: false },
      {
        ...detail,
        activeJob: omit(detail.activeJob, "threadId"),
      },
      {
        ...detail,
        activeJob: { ...detail.activeJob, extraThreadId: "thread-2" },
      },
      {
        ...detail,
        activeJob: omit(detail.activeJob, "turnIds"),
      },
      {
        ...detail,
        activeJob: { ...detail.activeJob, extraTurnIds: [] },
      },
      omit(detail, "live"),
      { ...detail, live: { state: "unknown", errorCode: null, retryable: false } },
      { ...detail, live: { state: "interrupted", errorCode: null } },
      {
        ...detail,
        workflow: { ...detail.workflow, primary: "unknown" },
      },
      {
        ...detail,
        workflow: {
          ...detail.workflow,
          allowedActions: ["rename", "rename"],
        },
      },
      {
        ...detail,
        workflow: omit(detail.workflow, "blocksNewLive"),
      },
      {
        ...detail,
        workflow: { ...detail.workflow, blocksNewLive: "false" },
      },
      {
        ...detail,
        workflow: { ...detail.workflow, primary: "meetingSaveFailed" },
      },
    ]) {
      expect(() => decodeMeetingDetailResource(invalid)).toThrow(MeetingContractError);
    }
    expect(() =>
      decodeMeetingListResource({
        data: [{
          ...summary,
          workflow: { ...summary.workflow, extra: true },
        }],
      })
    ).toThrow(MeetingContractError);
  });
});

function omit<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const result = { ...value };
  delete result[key];
  return result;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}
