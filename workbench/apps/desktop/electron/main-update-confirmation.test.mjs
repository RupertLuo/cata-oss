import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Category: core regression. Trigger: update consent wiring or warning contract changes.
// Minimum entry: node --test apps/desktop/electron/main-update-confirmation.test.mjs
// Proves confirmation wiring and warning copy from repository source; no runtime fixture.
// desktop-updater.test.mjs owns consent/cancellation behavior and installation ordering.
// These checks do not prove a native dialog or update handoff.
test("Main owns the single force-update confirmation contract", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  const confirmation = await readFile(new URL("./desktop-quit.mjs", import.meta.url), "utf8");
  assert.match(source, /confirmInstall: confirmDesktopUpdateInstall/u);
  assert.match(confirmation, /buttons: \["取消", "强制结束任务并重启更新"\]/u);
  assert.match(confirmation, /message: "继续升级将强制中断所有任务，包括确认期间新启动的任务。"/u);
  assert.match(confirmation, /检查时未检测到运行中的任务；该快照不是安装冻结后的最终状态。/u);
  assert.doesNotMatch(confirmation, /buttons: \["稍后"/u);
  assert.doesNotMatch(source, /update:confirm-install/u);
});
