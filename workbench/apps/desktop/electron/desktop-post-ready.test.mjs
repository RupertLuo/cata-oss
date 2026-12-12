import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopPostReady } from "./desktop-post-ready.mjs";

test("post-ready requires completion and settled bootstrap, coalesces, and does not await Office", async () => {
  for (const settleFirst of [false, true]) {
    const calls = [];
    const owner = createDesktopPostReady({
      isClosing: () => false,
      recordStage: () => calls.push("postReady"),
      startOffice: () => {
        calls.push("office");
        return new Promise(() => {});
      },
      startUpdates: () => calls.push("updates"),
      reportFailure: assert.fail,
    });
    if (settleFirst) owner.settleBootstrap();
    await Promise.resolve();
    assert.deepEqual(calls, []);
    const first = owner.schedule();
    assert.equal(owner.schedule(), first);
    if (!settleFirst) {
      await Promise.resolve();
      assert.deepEqual(calls, []);
      owner.settleBootstrap();
    }
    await first;
    assert.deepEqual(calls, ["postReady", "office", "updates"]);
  }
});

test("closing while bootstrap settles suppresses optional work", async () => {
  let closing = false;
  const owner = createDesktopPostReady({
    isClosing: () => closing,
    recordStage: assert.fail,
    startOffice: assert.fail,
    startUpdates: assert.fail,
    reportFailure: assert.fail,
  });
  const work = owner.schedule();
  closing = true;
  owner.settleBootstrap();
  await work;
});

test("post-ready failure is reported once without rerunning initialization", async () => {
  const failure = new Error("update failed");
  const reported = [];
  const owner = createDesktopPostReady({
    isClosing: () => false,
    recordStage: () => {},
    startOffice: () => {},
    startUpdates: async () => {
      throw failure;
    },
    reportFailure: (...args) => reported.push(args),
  });
  owner.settleBootstrap();
  await owner.schedule();
  await owner.schedule();
  assert.deepEqual(reported, [["desktop-update.post-ready", failure]]);
});
