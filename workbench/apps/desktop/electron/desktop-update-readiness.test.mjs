import assert from "node:assert/strict";
import test from "node:test";

import {
  mergeReadiness,
  readDesktopUpdateReadiness,
} from "./desktop-update-readiness.mjs";

test("accepts only the current Local Backend service and merges bounded host work", async () => {
  const result = await readDesktopUpdateReadiness({
    currentBootstrap: () => ({ serviceInstanceId: "service-current" }),
    hostWork: [{ category: "hostFileWriter", count: 2 }],
    requestDesktopLocalBackend: async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({
        schemaVersion: 1,
        serviceInstanceId: "service-current",
        complete: true,
        categories: [{ category: "automationRun", count: 3 }],
      })).toString("base64"),
    }),
  });
  assert.deepEqual(result, {
    schemaVersion: 1,
    complete: true,
    categories: [
      { category: "automationRun", count: 3 },
      { category: "hostFileWriter", count: 2 },
    ],
  });
});

test("fails safe for stale service, invalid categories, and transport failure", async () => {
  const responses = [
    { status: 200, value: { schemaVersion: 1, serviceInstanceId: "stale", complete: true, categories: [] } },
    {
      status: 200,
      value: {
        schemaVersion: 1,
        serviceInstanceId: "current",
        complete: true,
        categories: [{ category: "raw-task-name", count: 1 }],
      },
    },
    { status: 503, value: {} },
    { status: 200, body: "not-json" },
  ];
  const requests = [
    ...responses.map((response) => async () => ({
      status: response.status,
      body: response.body ?? Buffer.from(JSON.stringify(response.value)).toString("base64"),
    })),
    async () => { throw new Error("transport unavailable"); },
  ];
  for (const requestDesktopLocalBackend of requests) {
    const hostWork = [{ category: "hostFileWriter", count: 2 }];
    const result = await readDesktopUpdateReadiness({
      currentBootstrap: () => ({ serviceInstanceId: "current" }),
      hostWork,
      requestDesktopLocalBackend,
    });
    assert.deepEqual(result.categories, [
      { category: "hostFileWriter", count: 2 },
      { category: "unknown", count: 1 },
    ]);
    assert.equal(result.complete, false);
  }
});

test("fails safe without a current Local Backend while retaining host work", async () => {
  const result = await readDesktopUpdateReadiness({
    currentBootstrap: () => null,
    hostWork: [{ category: "hostToolOperation", count: 1 }],
    requestDesktopLocalBackend: async () => {
      throw new Error("must not request without a bootstrap");
    },
  });

  assert.deepEqual(result, {
    schemaVersion: 1,
    complete: false,
    categories: [
      { category: "hostToolOperation", count: 1 },
      { category: "unknown", count: 1 },
    ],
  });
});

test("does not accept renderer-only or arbitrary host category text", () => {
  assert.deepEqual(mergeReadiness({ complete: true, categories: [] }, [
    { category: "hostToolOperation", count: 1 },
    { category: "customer-file-name", count: 5 },
  ]), {
    schemaVersion: 1,
    complete: true,
    categories: [{ category: "hostToolOperation", count: 1 }],
  });
});
