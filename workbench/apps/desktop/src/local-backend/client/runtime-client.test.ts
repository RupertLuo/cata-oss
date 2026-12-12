import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "./bootstrap";
import { LocalApiError } from "../local-api-error";
import { createLocalApiTransport, type FetchLike } from "./local-api-transport";
import {
  createRuntimeClient,
  decodeBootstrapSnapshot,
  decodeMeetingTranscriptionResource,
} from "./runtime-client";

const token = "private-capability-token";
const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: token,
} satisfies TcpLocalBackendBootstrap;

describe("RuntimeClient", () => {
  it("preserves bootstrap, snapshot, and meeting routes", async () => {
    const transcription = meetingResource();
    const fetch = vi.fn<FetchLike>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.startsWith("/v1/meeting-transcription")) {
        return jsonResponse(transcription);
      }
      if (path === "/v1/snapshot") return jsonResponse(productSnapshot());
      if (path === "/v1/bootstrap") return jsonResponse(bootstrapSnapshot());
      return jsonResponse({});
    });
    const client = createClient(fetch);

    await client.bootstrap();
    await client.snapshot();
    await client.readMeetingTranscription();
    await client.startMeetingTranscription(
      { source: "onlineLive" },
      "meeting-start-1",
    );
    await client.stopMeetingTranscription("meeting-stop-1");
    await client.pauseMeetingTranscription("meeting-pause-1");
    await client.resumeMeetingTranscription("meeting-resume-1");
    await client.abortMeetingTranscription("meeting-abort-1");

    expect(fetch.mock.calls.map(([url, init]) => [
      init?.method ?? "GET",
      new URL(String(url)).pathname,
      new Headers(init?.headers).get("x-catalyst-request-id"),
      init?.body ? JSON.parse(String(init.body)) : undefined,
    ])).toEqual([
      ["GET", "/v1/bootstrap", null, undefined],
      ["GET", "/v1/snapshot", null, undefined],
      ["GET", "/v1/meeting-transcription", null, undefined],
      [
        "POST",
        "/v1/meeting-transcription/start",
        "meeting-start-1",
        { source: "onlineLive" },
      ],
      ["POST", "/v1/meeting-transcription/stop", "meeting-stop-1", undefined],
      ["POST", "/v1/meeting-transcription/pause", "meeting-pause-1", undefined],
      ["POST", "/v1/meeting-transcription/resume", "meeting-resume-1", undefined],
      ["POST", "/v1/meeting-transcription/abort", "meeting-abort-1", undefined],
    ]);
  });

  describe("bootstrap response contract", () => {
    it("decodes the Rust state and ignores additive fields", () => {
      expect(decodeBootstrapSnapshot({
        ...bootstrapSnapshot(),
        futureCapability: { enabled: true },
      })).toEqual({
        apiVersion: "v1",
        serviceInstanceId: "service-1",
        state: "booting",
        privateProtocolVersion: 36,
      });
    });

    it("rejects invalid versions, identities, states, and protocol versions", () => {
      for (const value of [
        { ...bootstrapSnapshot(), apiVersion: "v2" },
        { ...bootstrapSnapshot(), serviceInstanceId: "" },
        { ...bootstrapSnapshot(), serviceInstanceId: `service\0forged` },
        { ...bootstrapSnapshot(), serviceInstanceId: "s".repeat(129) },
        { ...bootstrapSnapshot(), state: "booting" },
        { ...bootstrapSnapshot(), state: "future" },
        { ...bootstrapSnapshot(), privateProtocolVersion: 0 },
        { ...bootstrapSnapshot(), privateProtocolVersion: 1.5 },
      ]) {
        expect(() => decodeBootstrapSnapshot(value)).toThrowError(
          expect.objectContaining({ code: "response_contract_invalid" }),
        );
      }
    });
  });

  it("rejects snapshots without complete account authority metadata", async () => {
    const missingEpoch = productSnapshot();
    delete (missingEpoch.account as { accountEpoch?: number }).accountEpoch;
    const client = createClient(vi.fn(async () => jsonResponse(missingEpoch)));

    await expect(client.snapshot()).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
  });

  it("rejects product/account state mismatches and unknown snapshot expansion", async () => {
    for (const snapshot of [
      { ...productSnapshot(), state: "ready" },
      {
        ...productSnapshot(),
        state: "signedOut",
        account: {
          authenticated: true,
          access: "active",
          accountEpoch: 2,
          authoritySource: "live",
          accountId: "fixture",
          capabilities: [],
        },
      },
      { ...productSnapshot(), mockControlCapability: "forged" },
    ]) {
      const client = createClient(vi.fn(async () => jsonResponse(snapshot)));
      await expect(client.snapshot()).rejects.toMatchObject({
        code: "response_contract_invalid",
      });
    }
  });

  it("strictly decodes meeting progress and source-specific completed state", async () => {
    const resource = meetingResource({
      state: "transcribing",
      progress: {
        stage: "transcribing",
        processedMs: 120_000,
        totalMs: 300_000,
        completedSegments: 8,
        totalSegments: 20,
        estimatedRemainingMs: 180_000,
      },
    });
    expect(decodeMeetingTranscriptionResource(resource)).toEqual(resource);
    expect(() => decodeMeetingTranscriptionResource({
      ...resource,
      progress: {
        ...(resource.progress as unknown as Record<string, unknown>),
        processedMs: 300_001,
      },
    })).toThrowError();

    const completedLive = meetingResource({
      state: "completed",
      transcriptPath: null,
      recordingPaths: ["C:\\meeting\\recording.m4a"],
      recordingAvailable: true,
      segments: [],
    });
    expect(decodeMeetingTranscriptionResource(completedLive)).toEqual(completedLive);

    const client = createClient(vi.fn(async () => jsonResponse({
      ...completedLive,
      source: "audioUpload",
    })));
    await expect(client.readMeetingTranscription()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("rejects expanded or incomplete runtime diagnostics", async () => {
    const validChecks = [
      { id: "localApi", status: "pass", code: "local_api_ready" },
      {
        id: "privateProtocol",
        status: "pass",
        code: "private_protocol_ready",
      },
    ];
    const expanded = createClient(vi.fn(async () => jsonResponse({
      ...diagnostics(validChecks),
      platform: "token=DO_NOT_RENDER_RUNTIME",
    })));
    await expect(expanded.readRuntimeDiagnostics()).rejects.toMatchObject({
      code: "response_contract_invalid",
    });

    for (const checks of [
      [],
      validChecks.slice(0, 1),
      [validChecks[0], validChecks[0]],
      [validChecks[0], { id: "futureCheck", status: "pass", code: "ready" }],
    ]) {
      const client = createClient(
        vi.fn(async () => jsonResponse(diagnostics(checks))),
      );
      await expect(client.readRuntimeDiagnostics()).rejects.toMatchObject({
        code: "response_contract_invalid",
      });
    }
  });

  it("accepts a bounded non-Codex Agent Runtime implementation identity", async () => {
    const value = diagnostics([
      { id: "localApi", status: "pass", code: "local_api_ready" },
      { id: "privateProtocol", status: "pass", code: "private_protocol_ready" },
    ]);
    value.runtime = "pi-agent";
    const client = createClient(vi.fn(async () => jsonResponse(value)));

    await expect(client.readRuntimeDiagnostics()).resolves.toMatchObject({
      runtime: "pi-agent",
    });
  });

  it("opens events with the authenticated non-echoed subprotocol", () => {
    const websocket = {} as WebSocket;
    const websocketFactory = vi.fn(() => websocket);
    const transport = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(),
      origin: "http://127.0.0.1:1420",
      websocketFactory,
    });
    const client = createRuntimeClient(transport);

    expect(client.createEventSocket(41)).toBe(websocket);
    expect(websocketFactory).toHaveBeenCalledWith(
      "ws://127.0.0.1:43123/v1/events?after=41",
      ["catalyst-v1", `catalyst-auth.${token}`],
    );
  });
});

function createClient(fetch: FetchLike) {
  return createRuntimeClient(createLocalApiTransport(bootstrap, {
    fetch,
    origin: "http://127.0.0.1:1420",
  }));
}

function meetingResource(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "meeting-1",
    source: "onlineLive",
    state: "recording",
    elapsedMs: 3_660,
    inputName: null,
    progress: null,
    segments: [{
      startMs: 3_660,
      endMs: null,
      speaker: null,
      text: "实时内容",
    }],
    transcriptPath: null,
    recordingPaths: [],
    recordingAvailable: false,
    errorCode: null,
    ...overrides,
  };
}

function productSnapshot() {
  return {
    revision: 1,
    state: "signedOut",
    account: {
      authenticated: false,
      access: "signedOut",
      accountEpoch: 1,
      authoritySource: "live",
      capabilities: [],
    },
    runtime: { status: "ready", privateProtocolVersion: 36 },
  };
}

function bootstrapSnapshot() {
  return {
    apiVersion: "v1",
    serviceInstanceId: "service-1",
    state: "starting",
    privateProtocolVersion: 36,
  };
}

function diagnostics(checks: unknown[]) {
  return {
    runtime: "catalyst-app-server",
    apiVersion: "v1",
    privateProtocolVersion: 36,
    productState: "ready",
    platform: "windows",
    architecture: "x64",
    checks,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}
