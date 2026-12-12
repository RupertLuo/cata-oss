import assert from "node:assert/strict";
import test from "node:test";

import {
  BROWSER_RESPONSE_TOO_LARGE_ERROR,
  browserCommandResponseLimit,
  enforceBrowserCommandResponseBudget,
} from "./browser-command-response-budget.mjs";

test("assigns larger response budgets only to data-producing command classes", () => {
  assert.equal(browserCommandResponseLimit({ action: "navigate" }), 256 * 1024);
  assert.equal(browserCommandResponseLimit({ action: "extract" }), 1024 * 1024);
  assert.equal(browserCommandResponseLimit({ action: "exec" }), 4 * 1024 * 1024);
  assert.equal(browserCommandResponseLimit({ action: "cdp", cdpMethod: "Runtime.evaluate" }), 4 * 1024 * 1024);
  assert.equal(browserCommandResponseLimit({ action: "cdp", cdpMethod: "Network.getResponseBody" }), 16 * 1024 * 1024);
  assert.equal(browserCommandResponseLimit({ action: "network-capture-read" }), 16 * 1024 * 1024);
});

test("measures the complete serialized envelope in UTF-8 bytes", () => {
  const command = { id: "command-1", action: "exec" };
  const result = {
    id: "command-1",
    ok: true,
    data: "\u4e2d".repeat(10),
    session: "followed-companies-qcc",
    surface: "user-browser",
    window_mode: "background",
    browserScope: { serviceInstanceId: "service-1", accountEpoch: 1, ownerNamespaceId: "owner-a" },
  };
  const exactBytes = Buffer.byteLength(JSON.stringify(result));

  assert.equal(enforceBrowserCommandResponseBudget(command, result, exactBytes), result);
  assert.deepEqual(enforceBrowserCommandResponseBudget(command, result, exactBytes - 1), {
    id: "command-1",
    ok: false,
    error: BROWSER_RESPONSE_TOO_LARGE_ERROR,
    session: "followed-companies-qcc",
    surface: "user-browser",
    window_mode: "background",
    browserScope: result.browserScope,
  });
});

test("rejects non-serializable command results without exposing the value", () => {
  const data = {};
  data.self = data;
  assert.deepEqual(
    enforceBrowserCommandResponseBudget(
      { id: "command-1", action: "exec" },
      { id: "command-1", ok: true, data },
    ),
    {
      id: "command-1",
      ok: false,
      error: "Browser command response is not serializable.",
    },
  );
});

test("oversized fallback metadata is omitted from the fixed failure envelope", () => {
  const result = {
    id: "x".repeat(300),
    ok: true,
    data: "x".repeat(1024),
    session: "s".repeat(200),
    browserScope: { serviceInstanceId: "s".repeat(200), accountEpoch: 1, ownerNamespaceId: "owner" },
  };
  const failure = enforceBrowserCommandResponseBudget({ action: "navigate" }, result, 1);

  assert.deepEqual(failure, {
    id: "",
    ok: false,
    error: BROWSER_RESPONSE_TOO_LARGE_ERROR,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(failure)) < 256);
});
