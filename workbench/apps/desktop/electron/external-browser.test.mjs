import assert from "node:assert/strict";
import test from "node:test";
import { registerExternalBrowserIpc } from "./external-browser.mjs";

test("opens web addresses and rejects file, executable, credential and malformed URLs", async () => {
  let handler;
  const opened = [];
  registerExternalBrowserIpc({
    ipcMain: { handle: (_name, callback) => { handler = callback; } },
    shell: { openExternal: async (url) => opened.push(url) },
    nativeFailed: () => ({ status: "failed" }),
  });
  assert.deepEqual(await handler({}, "https://example.com/report?q=a"), { status: "opened" });
  for (const url of ["file:///tmp/a", "javascript:alert(1)", "cmd:run", "https://a:b@example.com", "invalid", null]) {
    assert.deepEqual(await handler({}, url), { status: "failed" });
  }
  assert.deepEqual(opened, ["https://example.com/report?q=a"]);
});
