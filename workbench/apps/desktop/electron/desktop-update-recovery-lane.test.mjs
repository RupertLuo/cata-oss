import assert from "node:assert/strict";
import test from "node:test";

import { isDesktopUpdateRecoveryRead } from "./desktop-update-recovery-lane.mjs";

test("allows only bootstrap, snapshot, and one canonical thread read during recovery", () => {
  for (const path of ["/v1/bootstrap", "/v1/snapshot", "/v1/threads/thread-1"]) {
    assert.equal(isDesktopUpdateRecoveryRead({ method: "GET", path }), true);
  }
  for (const descriptor of [
    { method: "POST", path: "/v1/threads/thread-1/turns" },
    { method: "GET", path: "/v1/threads/thread-1?owner=other" },
    { method: "GET", path: "/v1/settings" },
    { method: "GET", path: "/v1/snapshot", body: "payload" },
    { method: "DELETE", path: "/v1/threads/thread-1" },
  ]) {
    assert.equal(isDesktopUpdateRecoveryRead(descriptor), false);
  }
});
