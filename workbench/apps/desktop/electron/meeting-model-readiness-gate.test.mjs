import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { gateMeetingTranscriptionStart } from "./meeting-model-readiness-gate.mjs";

const encoded = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const requestBody = (path) => {
  if (path.startsWith("/v1/meeting-transcription/start")) {
    return encoded({ source: "offlineLive" });
  }
  if (path === "/v1/meetings/live/start") {
    return encoded({ kind: "offlineLive" });
  }
  if (path.endsWith("/generate")) {
    return encoded({
      outputs: ["brief"],
      modelId: "gpt-5.4",
      reasoningEffort: "medium",
    });
  }
  return null;
};
const mutation = (path, body = requestBody(path)) => ({
  method: "POST",
  path,
  headers: [["x-catalyst-request-id", "meeting-request"]],
  body,
});
const LIVE_START = mutation("/v1/meetings/live/start");

test("enabled Meeting start waits for empty-cache model preparation before forwarding", async () => {
  let releasePreparation;
  let forwarded = 0;
  const preparation = new Promise((resolve) => { releasePreparation = resolve; });
  const result = gateMeetingTranscriptionStart(LIVE_START, {
    enabled: true,
    ensurePrepared: () => preparation,
    forward: async () => { forwarded += 1; return { status: 200 }; },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(forwarded, 0);
  releasePreparation();
  assert.deepEqual(await result, { status: 200 });
  assert.equal(forwarded, 1);
});

test("enabled Meeting start stays responsive while background preparation is running", async () => {
  let finishPreparation;
  let forwarded = 0;
  const preparation = new Promise((resolve) => { finishPreparation = resolve; });

  const response = await gateMeetingTranscriptionStart(LIVE_START, {
    enabled: true,
    ensurePrepared: () => preparation,
    isPrepared: () => false,
    forward: async () => { forwarded += 1; return { status: 200 }; },
  });

  assert.equal(response.status, 503);
  assert.equal(forwarded, 0);
  finishPreparation();
  await preparation;
});

test("enabled Meeting operations that can launch FunASR prepare models first", async () => {
  for (const path of [
    "/v1/meeting-transcription/start?source=desktop",
    "/v1/meeting-transcription/resume",
    `/v1/meetings/${"a".repeat(32)}/live/resume`,
    `/v1/meetings/${"a".repeat(32)}/generate`,
    `/v1/meetings/${"a".repeat(32)}/jobs/${"b".repeat(32)}/continue`,
  ]) {
    let prepared = 0;
    let forwarded = 0;
    const response = { status: 201 };

    assert.equal(
      await gateMeetingTranscriptionStart(
        mutation(path),
        {
          enabled: true,
          ensurePrepared: async () => { prepared += 1; },
          forward: async () => { forwarded += 1; return response; },
        },
      ),
      response,
      path,
    );
    assert.equal(prepared, 1, path);
    assert.equal(forwarded, 1, path);
  }
});

test("enabled preparation failure returns stable unavailable without forwarding", async () => {
  let forwarded = 0;
  const response = await gateMeetingTranscriptionStart(LIVE_START, {
    enabled: true,
    ensurePrepared: async () => { throw new Error("models unavailable"); },
    forward: async () => { forwarded += 1; },
  });

  assert.equal(forwarded, 0);
  assert.equal(response.status, 503);
  assert.deepEqual(response.headers, [["content-type", "application/json"]]);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(response.body)), {
    code: "meeting_transcription_unavailable",
    message: "Meeting transcription is unavailable.",
    action: "Voice models are being prepared in the background. Try again shortly.",
  });
});

test("unrelated and disabled-mode requests bypass model preparation", async () => {
  for (const [enabled, request] of [
    [true, mutation("/v1/threads")],
    [true, { method: "GET", path: "/v1/meetings" }],
    [true, mutation("/v1/meetings/import")],
    [true, mutation("/v1/meetings/not-an-id/live/resume")],
    [true, mutation("/v1/meetings/meeting/live/pause")],
    [true, mutation("/v1/meetings/meeting/minutes/version/edit")],
    [true, { method: "POST", path: "/v1/meetings/live/start", headers: [] }],
    [false, LIVE_START],
  ]) {
    let prepared = 0;
    let forwarded = 0;
    await gateMeetingTranscriptionStart(request, {
      enabled,
      ensurePrepared: async () => { prepared += 1; },
      forward: async () => { forwarded += 1; },
    });
    assert.equal(prepared, 0);
    assert.equal(forwarded, 1);
  }
});

test("invalid request bodies reach Core validation without triggering a model download", async () => {
  for (const request of [
    mutation("/v1/meetings/live/start", encoded({ kind: "imported" })),
    mutation("/v1/meeting-transcription/start", encoded({ source: "offlineLive", inputPath: "/tmp/a.wav" })),
    mutation("/v1/meeting-transcription/start", encoded({ source: "audioUpload", inputPath: "relative.wav" })),
    mutation("/v1/meeting-transcription/start", encoded({
      source: "audioUpload", inputPath: path.resolve("a".repeat(20 * 1024)),
    })),
    mutation(`/v1/meetings/${"a".repeat(32)}/generate`, encoded({ outputs: [], modelId: "gpt-5.4", reasoningEffort: "medium" })),
    mutation(`/v1/meetings/${"a".repeat(32)}/generate`, encoded({
      outputs: ["brief"], modelId: "gpt-5.4", reasoningEffort: "medium", prompt: null,
    })),
    mutation(`/v1/meetings/${"a".repeat(32)}/generate`, encoded({
      outputs: ["brief"], modelId: "gpt-5.4\u0085", reasoningEffort: "medium",
    })),
    mutation(`/v1/meetings/${"a".repeat(32)}/live/resume`, encoded({ unexpected: true })),
    mutation(`/v1/meetings/${"a".repeat(32)}/jobs/${"b".repeat(32)}/continue`, encoded({ unexpected: true })),
  ]) {
    let prepared = 0;
    let forwarded = 0;
    await gateMeetingTranscriptionStart(request, {
      enabled: true,
      ensurePrepared: async () => { prepared += 1; },
      forward: async () => { forwarded += 1; },
    });
    assert.equal(prepared, 0, request.path);
    assert.equal(forwarded, 1, request.path);
  }
});

test("Core-compatible optional fields and resume bodies cannot bypass preparation", async () => {
  for (const request of [
    mutation("/v1/meeting-transcription/start", encoded({ source: "offlineLive", inputPath: null })),
    mutation("/v1/meetings/live/start", encoded({ kind: "offlineLive", title: null })),
    mutation("/v1/meeting-transcription/resume", encoded({ ignoredByCore: true })),
  ]) {
    let prepared = 0;
    await gateMeetingTranscriptionStart(request, {
      enabled: true,
      ensurePrepared: async () => { prepared += 1; },
      forward: async () => ({ status: 200 }),
    });
    assert.equal(prepared, 1, request.path);
  }
});

test("onlineLive start rejects cleanly with 403 when Screen Recording permission is missing", async () => {
  let forwarded = 0;
  const response = await gateMeetingTranscriptionStart(
    mutation("/v1/meetings/live/start", encoded({ kind: "onlineLive", title: "线上例会" })),
    {
      enabled: true,
      isPrepared: () => true,
      ensurePrepared: async () => undefined,
      hasOnlineLivePermission: () => false,
      forward: async () => { forwarded += 1; return { status: 200 }; },
    },
  );
  assert.equal(forwarded, 0);
  assert.equal(response.status, 403);
  assert.equal(
    JSON.parse(new TextDecoder().decode(response.body)).code,
    "meeting_screen_recording_permission_required",
  );
});
