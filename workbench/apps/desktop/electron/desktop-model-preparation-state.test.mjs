import assert from "node:assert/strict";
import test from "node:test";

import { createDesktopModelPreparationState } from "./desktop-model-preparation-state.mjs";

test("publishes bounded model download progress and terminal readiness", () => {
  const published = [];
  const state = createDesktopModelPreparationState({
    publish: (value) => published.push(value),
  });

  assert.deepEqual(state.current(), { state: "idle" });
  state.begin();
  state.progress({ type: "plan", components: ["funasr"], totalBytes: 500 });
  state.progress({
    type: "downloadProgress",
    component: "funasr",
    completedBytes: 125,
    totalBytes: 500,
  });
  state.ready();

  assert.deepEqual(published, [
    { state: "downloading", completedBytes: 0, totalBytes: null },
    { state: "downloading", completedBytes: 0, totalBytes: 500 },
    { state: "downloading", completedBytes: 125, totalBytes: 500 },
    { state: "ready" },
  ]);
  assert.deepEqual(state.current(), { state: "ready" });
});

test("publishes retryable failure without exposing internal diagnostics", () => {
  const published = [];
  const state = createDesktopModelPreparationState({
    publish: (value) => published.push(value),
  });

  state.begin();
  state.failed();

  assert.deepEqual(published.at(-1), { state: "failed", retryable: true });
  assert.deepEqual(state.current(), { state: "failed", retryable: true });
});
