import assert from "node:assert/strict";
import test from "node:test";

import { createRendererBusinessReadiness } from "./renderer-business-readiness.mjs";

test("accepts only the current service after the expected Renderer navigation", async () => {
  const readiness = createRendererBusinessReadiness({
    currentBootstrap: () => ({ serviceInstanceId: "service-new" }),
  });
  readiness.navigationStarted("navigation-old-0123456789abcdef");
  const ready = readiness.waitForNext("service-new", 1_000);

  assert.equal(readiness.accept({
    serviceInstanceId: "service-old",
    latest: 8,
    navigationId: "navigation-old-0123456789abcdef",
  }), false);
  assert.equal(readiness.accept({
    serviceInstanceId: "service-new",
    latest: 8,
    navigationId: "navigation-old-0123456789abcdef",
  }), true);
  let settled = false;
  void ready.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);

  readiness.navigationStarted("navigation-new-0123456789abcdef");
  assert.equal(readiness.accept({
    serviceInstanceId: "service-new",
    latest: 9,
    navigationId: "navigation-old-0123456789abcdef",
  }), false);
  const proof = {
    serviceInstanceId: "service-new",
    latest: 9,
    navigationId: "navigation-new-0123456789abcdef",
  };
  assert.equal(readiness.accept(proof), true);
  assert.deepEqual(await ready, proof);
});

test("load failure rejects the pending recovery proof", async () => {
  const readiness = createRendererBusinessReadiness({
    currentBootstrap: () => ({ serviceInstanceId: "service-1" }),
  });
  const ready = readiness.waitForNext("service-1", 1_000);
  readiness.navigationStarted("navigation-token-0123456789abcdef");
  readiness.reject(new Error("renderer load failed"));

  await assert.rejects(ready, /renderer load failed/u);
});

test("fails closed when Main does not provide a valid navigation token", () => {
  const readiness = createRendererBusinessReadiness({
    currentBootstrap: () => ({ serviceInstanceId: "service-1" }),
  });

  assert.equal(readiness.navigationStarted("customer/path"), false);
  assert.equal(readiness.accept({
    serviceInstanceId: "service-1",
    latest: 1,
    navigationId: "customer/path",
  }), false);
});
