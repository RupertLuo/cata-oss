import assert from "node:assert/strict";
import test from "node:test";
import { createCataOfficeEditorInitialization } from "./editor-initialization.mjs";
import { createDesktopResourceStack } from "../desktop-resource-stack.mjs";

function fixture() {
  let resources = createDesktopResourceStack({ generation: 1 });
  const deferred = Promise.withResolvers();
  const closes = [];
  const host = {
    closeAll: async (options) => {
      closes.push(options);
      return true;
    },
  };
  let acquisitions = 0;
  const owner = createCataOfficeEditorInitialization({
    currentResources: () => resources,
    createHost: () => {
      acquisitions++;
      return deferred.promise;
    },
    recordElectronBestEffortFailure: () => {},
  });
  return {
    owner,
    deferred,
    host,
    closes,
    acquisitions: () => acquisitions,
    resources: () => resources,
    replace: () => {
      resources = createDesktopResourceStack({ generation: 2 });
    },
  };
}

test("post-ready initialization coalesces and teardown releases its editor", async () => {
  const f = fixture();
  const first = f.owner.begin();
  assert.equal(first, f.owner.begin());
  f.deferred.resolve(f.host);
  assert.equal(await first, f.host);
  assert.equal(f.acquisitions(), 1);
  await f.resources().shutdown();
  assert.deepEqual(f.closes, [{ force: true }]);
  assert.equal(f.owner.current(), null);
  assert.equal(await f.owner.begin(), null);
});

test("an editor acquired after shutdown is closed without becoming current", async () => {
  const f = fixture();
  const pending = f.owner.begin();
  await f.resources().shutdown();
  f.deferred.resolve(f.host);
  assert.equal(await pending, null);
  assert.equal(f.owner.current(), null);
  assert.deepEqual(f.closes, [{ force: true }]);
});

test("a superseded generation cannot publish a late editor", async () => {
  const f = fixture();
  const pending = f.owner.begin();
  f.replace();
  f.deferred.resolve(f.host);
  assert.equal(await pending, null);
  assert.deepEqual(f.closes, [{ force: true }]);
});

test("timeout completes optional startup and disposes the late result", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const deferred = Promise.withResolvers();
  const resources = createDesktopResourceStack({ generation: 1 });
  const failures = [];
  let closed = false;
  const owner = createCataOfficeEditorInitialization({
    currentResources: () => resources,
    createHost: () => deferred.promise,
    recordElectronBestEffortFailure: (operation) => failures.push(operation),
    timeoutMs: 10,
  });
  const pending = owner.begin();
  t.mock.timers.tick(10);
  assert.equal(await pending, null);
  deferred.resolve({
    closeAll: async () => {
      closed = true;
    },
  });
  await deferred.promise;
  assert.equal(closed, true);
  assert.equal(owner.current(), null);
  assert.deepEqual(failures, ["cata-office.editor.start-timeout"]);
});
