import assert from "node:assert/strict";
import test from "node:test";

import { startBrowserToolServer } from "./browser-tool-server.mjs";

test("forwards authenticated commands to the visible agent session", async (t) => {
  const calls = [];
  const server = await startBrowserToolServer({
    dispatch: async (command) => {
      calls.push(command);
      return { ok: true, url: command.url };
    },
  });
  t.after(() => server.stop());

  const response = await command(server, { action: "navigate", url: "https://example.com" });

  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{
    action: "navigate",
    url: "https://example.com",
    session: "catalyst-agent-browser",
  }]);
  assert.deepEqual(await response.json(), { ok: true, url: "https://example.com" });
});

test("preserves an explicit session", async (t) => {
  let received;
  const server = await startBrowserToolServer({ dispatch: async (value) => { received = value; return { ok: true }; } });
  t.after(() => server.stop());

  await command(server, { action: "bind", session: "external-browser" });

  assert.equal(received.session, "external-browser");
});

test("runs authenticated commands through the update lifecycle gate", async (t) => {
  const order = [];
  const server = await startBrowserToolServer({
    dispatch: async () => { order.push("dispatch"); return { ok: true }; },
    runDispatch: async (operation) => {
      order.push("gate");
      return operation();
    },
  });
  t.after(() => server.stop());

  const response = await command(server, { action: "bind" });

  assert.equal(response.status, 200);
  assert.deepEqual(order, ["gate", "dispatch"]);
});

test("rejects missing and incorrect bearer tokens", async (t) => {
  const server = await startBrowserToolServer({ dispatch: async () => ({ ok: true }) });
  t.after(() => server.stop());

  const missing = await fetch(`${server.url}/v1/browser/commands`, { method: "POST", body: "{}" });
  const incorrect = await fetch(`${server.url}/v1/browser/commands`, {
    method: "POST",
    headers: { authorization: "Bearer incorrect" },
    body: "{}",
  });

  assert.equal(missing.status, 401);
  assert.equal(incorrect.status, 401);
});

test("rejects malformed JSON and oversized bodies", async (t) => {
  const server = await startBrowserToolServer({ dispatch: async () => ({ ok: true }), maxBodyBytes: 16 });
  t.after(() => server.stop());

  const malformed = await fetch(`${server.url}/v1/browser/commands`, {
    method: "POST",
    headers: { authorization: `Bearer ${server.token}` },
    body: "{",
  });
  assert.equal(malformed.status, 400);

  await assert.rejects(() => command(server, { value: "x".repeat(100) }));
});

test("hides dispatcher failures", async (t) => {
  const server = await startBrowserToolServer({ dispatch: async () => { throw new Error("secret stack detail"); } });
  t.after(() => server.stop());

  const response = await command(server, { action: "bind" });

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { ok: false, error: "Electron browser command failed." });
});

test("applies the command response budget before writing the loopback response", async (t) => {
  const server = await startBrowserToolServer({
    dispatch: async () => ({ id: "large", ok: true, data: "x".repeat(256 * 1024) }),
  });
  t.after(() => server.stop());

  const response = await command(server, { id: "large", action: "navigate" });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    id: "large",
    ok: false,
    error: "Browser command response exceeds the allowed size.",
  });
});

test("returns 404 for unsupported routes", async (t) => {
  const server = await startBrowserToolServer({ dispatch: async () => ({ ok: true }) });
  t.after(() => server.stop());

  const response = await fetch(`${server.url}/unknown`);

  assert.equal(response.status, 404);
});

test("stop coalesces and lets an accepted dispatch finish within its drain budget", async () => {
  let release;
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  const server = await startBrowserToolServer({
    dispatch: () => new Promise((resolve) => {
      release = () => resolve({ ok: true });
      started();
    }),
    stopTimeoutMs: 100,
  });
  const response = command(server, { action: "bind" });
  await entered;

  const first = server.stop();
  const second = server.stop();
  assert.equal(first, second);
  release();

  assert.equal((await response).status, 200);
  await first;
  await assert.rejects(() => command(server, { action: "bind" }));
});

// Core loopback regression: a disconnected caller does not undo accepted work.
// The fixture owns its local server and controlled dispatch; no real browser or site is used.
test("a lost caller response leaves accepted side effects owned until dispatch finishes", { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let effects = 0;
  const server = await startBrowserToolServer({
    dispatch: async () => {
      effects += 1;
      entered.resolve();
      await finish.promise;
      return { ok: true };
    },
  });
  const controller = new AbortController();
  const response = fetch(`${server.url}/v1/browser/commands`, {
    method: "POST",
    headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "exec", code: "submit()" }),
    signal: controller.signal,
  });
  // Observe rejection from the outset so assertion failures cannot leave it unowned.
  const outcome = response.then(() => "response", () => "disconnected");
  try {
    await entered.promise;
    controller.abort();
    assert.equal(await outcome, "disconnected");
    assert.equal(effects, 1);
    finish.resolve();
    await server.stop();
    assert.equal(effects, 1, "transport shutdown must never redispatch the command");
  } finally {
    controller.abort();
    finish.resolve();
    await outcome;
    await server.stop();
  }
});

test("stop closes the owned connection after a dispatch exceeds its budget", async () => {
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  const server = await startBrowserToolServer({
    dispatch: () => new Promise(() => { started(); }),
    stopTimeoutMs: 1,
  });
  const response = command(server, { action: "bind" });
  await entered;

  await server.stop();

  await assert.rejects(() => response);
});

function command(server, body) {
  return fetch(`${server.url}/v1/browser/commands`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${server.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}
