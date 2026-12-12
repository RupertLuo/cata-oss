import assert from "node:assert/strict";
import test from "node:test";

import {
  microphoneSettingsUrl,
  requestMicrophoneAccess,
} from "./microphone-permission.mjs";

test("returns granted without consulting macOS APIs on other platforms", async () => {
  let reads = 0;
  let asks = 0;
  const result = await requestMicrophoneAccess({
    platform: "win32",
    getStatus: () => { reads += 1; return "denied"; },
    ask: async () => { asks += 1; return false; },
  });
  assert.deepEqual(result, { status: "granted" });
  assert.equal(reads, 0);
  assert.equal(asks, 0);
});

test("returns existing terminal macOS permission states without prompting", async () => {
  for (const status of ["granted", "denied", "restricted", "unknown"]) {
    let asks = 0;
    const result = await requestMicrophoneAccess({
      platform: "darwin",
      getStatus: () => status,
      ask: async () => { asks += 1; return true; },
    });
    assert.deepEqual(result, { status });
    assert.equal(asks, 0);
  }
});

test("prompts exactly once when macOS permission is not determined", async () => {
  for (const [granted, status] of [[true, "granted"], [false, "denied"]]) {
    let asks = 0;
    const result = await requestMicrophoneAccess({
      platform: "darwin",
      getStatus: () => "not-determined",
      ask: async () => { asks += 1; return granted; },
    });
    assert.deepEqual(result, { status });
    assert.equal(asks, 1);
  }
});

test("reports permission API failures with sanitized native details", async () => {
  const reportFailure = (error) => ({
    code: "microphone_permission_request_failed",
    message: "The microphone permission request failed.",
    diagnostic: { source: "electron", rawMessage: error.message },
  });
  assert.deepEqual(await requestMicrophoneAccess({
    platform: "darwin",
    getStatus: () => { throw new Error("status unavailable"); },
    ask: async () => true,
    reportFailure,
  }), {
    status: "failed",
    code: "microphone_permission_request_failed",
    message: "The microphone permission request failed.",
    diagnostic: { source: "electron", rawMessage: "status unavailable" },
  });
  assert.deepEqual(await requestMicrophoneAccess({
    platform: "darwin",
    getStatus: () => "not-determined",
    ask: async () => { throw new Error("prompt failed"); },
    reportFailure,
  }), {
    status: "failed",
    code: "microphone_permission_request_failed",
    message: "The microphone permission request failed.",
    diagnostic: { source: "electron", rawMessage: "prompt failed" },
  });
});

test("opens only the canonical macOS microphone settings pane", () => {
  assert.equal(
    microphoneSettingsUrl("darwin"),
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  );
  assert.equal(microphoneSettingsUrl("win32"), null);
  assert.equal(microphoneSettingsUrl("linux"), null);
});
