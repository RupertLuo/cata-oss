import assert from "node:assert/strict";
import test from "node:test";

import { confirmLocalStoreRecovery } from "./local-store-recovery.mjs";

function description(artifacts = ["/data/settings-v1.json"]) {
  return {
    artifacts,
    quarantineRoot: "/data/.quarantined-data",
    diagnosticsRoot: "/data/diagnostics/observability-v1",
    coreLog: "/data/logs/catalyst-core.log",
  };
}

test("requires two explicit confirmations before rebuilding one module", async () => {
  const dialogs = [];
  const responses = [2, 1];
  const result = await confirmLocalStoreRecovery({
    dialog: {
      async showMessageBox(options) {
        dialogs.push(options);
        return { response: responses.shift() };
      },
    },
    parentWindow: null,
    shell: { showItemInFolder() {} },
    describe: async () => description(),
    domain: "settings",
  });

  assert.equal(result.status, "confirmed");
  assert.equal(dialogs.length, 2);
  assert.match(dialogs[0].detail, /\/data\/settings-v1\.json/u);
  assert.match(dialogs[0].detail, /使用空白数据启动/u);
  assert.match(dialogs[0].detail, /不会因此自动找回/u);
  assert.match(dialogs[0].detail, /联系技术支持/u);
  assert.match(dialogs[1].detail, /不会永久删除/u);
});

test("can reveal exact source data without approving recovery", async () => {
  const revealed = [];
  const responses = [1, 0];
  const result = await confirmLocalStoreRecovery({
    dialog: {
      async showMessageBox() {
        return { response: responses.shift() };
      },
    },
    parentWindow: null,
    shell: { showItemInFolder: (value) => revealed.push(value) },
    describe: async () => description(),
    domain: "settings",
  });

  assert.equal(result.status, "cancelled");
  assert.deepEqual(revealed, ["/data/settings-v1.json"]);
});

test("refuses recovery when no source artifact can be preserved", async () => {
  const dialogs = [];
  const result = await confirmLocalStoreRecovery({
    dialog: {
      async showMessageBox(options) {
        dialogs.push(options);
        return { response: 0 };
      },
    },
    parentWindow: null,
    shell: { showItemInFolder() {} },
    describe: async () => description([]),
    domain: "settings",
  });

  assert.equal(result.status, "failed");
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].detail, /diagnostics\/observability-v1/u);
  assert.match(dialogs[0].detail, /catalyst-core\.log/u);
});
