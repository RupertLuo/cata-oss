import assert from "node:assert/strict";
import test from "node:test";

import { createAuthorizedRendererIpc } from "./authorized-renderer-ipc.mjs";

function fixture({ authorize = () => undefined } = {}) {
  const handlers = new Map();
  const ipcMain = {
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
  };
  const authorizedIpc = createAuthorizedRendererIpc({ ipcMain, authorize });
  return { authorizedIpc, handlers };
}

test("authorizes the sender before invoking a registered handler", () => {
  const calls = [];
  const event = { sender: { id: 41 } };
  const { authorizedIpc, handlers } = fixture({
    authorize(value) {
      calls.push(["authorize", value]);
    },
  });
  authorizedIpc.handle("example:read", (receivedEvent, ...args) => {
    calls.push(["handler", receivedEvent, ...args]);
    return "ok";
  });

  assert.equal(handlers.get("example:read")(event, "first", 2), "ok");
  assert.deepEqual(calls, [
    ["authorize", event],
    ["handler", event, "first", 2],
  ]);
});

test("does not invoke the handler when authorization rejects the sender", () => {
  const denied = new Error("unauthorized renderer");
  let handlerCalled = false;
  const { authorizedIpc, handlers } = fixture({
    authorize() {
      throw denied;
    },
  });
  authorizedIpc.handle("example:write", () => {
    handlerCalled = true;
  });

  assert.throws(() => handlers.get("example:write")({ sender: {} }), denied);
  assert.equal(handlerCalled, false);
});

test("passes through synchronous exceptions and asynchronous results", async () => {
  const synchronousFailure = new Error("handler failed");
  const syncFixture = fixture();
  syncFixture.authorizedIpc.handle("example:sync", () => {
    throw synchronousFailure;
  });
  assert.throws(() => syncFixture.handlers.get("example:sync")({}), synchronousFailure);

  const asyncFixture = fixture();
  const result = Promise.resolve({ value: 7 });
  asyncFixture.authorizedIpc.handle("example:async", () => result);
  const returned = asyncFixture.handlers.get("example:async")({});
  assert.equal(returned, result);
  assert.deepEqual(await returned, { value: 7 });
});
