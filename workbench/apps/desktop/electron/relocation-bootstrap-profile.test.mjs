import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import test from "node:test";

import { registerRelocationBootstrapProfileCleanup } from "./relocation-bootstrap-profile.mjs";

test("removes only the exact disposable profile after Electron releases its windows", () => {
  const appObject = new EventEmitter();
  const processObject = new EventEmitter();
  const removed = [];
  const profileRoot = path.resolve(
    "/tmp/catalyst-relocation-bootstrap-owned-profile",
  );
  registerRelocationBootstrapProfileCleanup(profileRoot, {
    appObject,
    processObject,
    removeProfile: (...args) => removed.push(args),
  });

  appObject.emit("before-quit");
  processObject.emit("beforeExit");
  assert.deepEqual(removed, []);
  appObject.emit("quit");
  assert.deepEqual(removed, [[profileRoot, { recursive: true, force: true }]]);
  processObject.emit("exit");

  assert.deepEqual(removed, [[profileRoot, { recursive: true, force: true }]]);
});

test("rejects a path whose normalization could broaden cleanup scope", () => {
  assert.throws(
    () =>
      registerRelocationBootstrapProfileCleanup("/tmp/profile/..", {
        appObject: new EventEmitter(),
      }),
    /must be normalized/u,
  );
});
