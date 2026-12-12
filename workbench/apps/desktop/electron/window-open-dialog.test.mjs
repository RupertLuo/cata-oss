import assert from "node:assert/strict";
import test from "node:test";
import { createWindowOpenDialog } from "./window-open-dialog.mjs";

function harness(showOpenDialog) {
  const calls = [];
  const window = {
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: () => calls.push("restore"),
    show: () => calls.push("show"),
    focus: () => calls.push("focus"),
  };
  const pick = createWindowOpenDialog({ getWindow: () => window, dialog: { showOpenDialog } });
  return { calls, window, pick };
}

test("restores and focuses the owning window before opening a parented native chooser", async () => {
  const options = { properties: ["openFile"], filters: [{ name: "PPTX", extensions: ["pptx"] }] };
  const result = { canceled: false, filePaths: ["/fixture/research.pptx"] };
  const h = harness(async (parent, actual) => {
    assert.equal(parent, h.window);
    assert.equal(actual, options);
    assert.deepEqual(h.calls, ["restore", "show", "focus"]);
    return result;
  });
  assert.equal(await h.pick(options), result);
});

test("rejects a duplicate chooser then permits retry after native cancel", async () => {
  let finish;
  let opens = 0;
  const h = harness(() => { opens += 1; return new Promise((resolve) => { finish = resolve; }); });
  const first = h.pick({});
  await assert.rejects(h.pick({}), /already open/);
  assert.equal(opens, 1);
  finish({ canceled: true, filePaths: [] });
  await first;
  const second = h.pick({});
  assert.equal(opens, 2);
  finish({ canceled: true, filePaths: [] });
  await second;
});

test("releases the pending guard after failure and refuses an unavailable parent", async () => {
  let opens = 0;
  const h = harness(async () => { opens += 1; throw new Error("native failure"); });
  await assert.rejects(h.pick({}), /native failure/);
  await assert.rejects(h.pick({}), /native failure/);
  assert.equal(opens, 2);
  h.window.isDestroyed = () => true;
  await assert.rejects(h.pick({}), /unavailable/);
  assert.equal(opens, 2);
});
