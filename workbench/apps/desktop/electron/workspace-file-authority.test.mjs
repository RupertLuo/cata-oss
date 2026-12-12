// Boundary: Electron tests for resolving typed workspace roots through Cata Local Backend authority.

import assert from "node:assert/strict";
import test from "node:test";

import { resolveAuthorizedWorkspaceRoot } from "./workspace-file-authority.mjs";

function response(payload, status = 200) {
  return {
    status,
    headers: [["content-type", "application/json"]],
    body: Buffer.from(JSON.stringify(payload)).toString("base64"),
  };
}

test("resolves thread and project roots through exact Local Backend routes", async () => {
  const calls = [];
  const request = async (descriptor) => {
    calls.push(descriptor);
    return descriptor.path.includes("/thread/")
      ? response({ rootKey: "thread:thread/1", canonicalRoot: "C:/managed/w" })
      : response({ rootKey: "project:project 1", canonicalRoot: "D:/project" });
  };

  assert.equal(await resolveAuthorizedWorkspaceRoot(
    { type: "threadWorkspace", threadId: "thread/1" },
    request,
  ), "C:/managed/w");
  assert.equal(await resolveAuthorizedWorkspaceRoot(
    { type: "project", projectId: "project 1" },
    request,
  ), "D:/project");
  assert.deepEqual(calls.map((call) => call.path), [
    "/v1/file-roots/thread/thread%2F1/host-root",
    "/v1/file-roots/project/project%201/host-root",
  ]);
});

test("rejects forged target shapes before requesting Local Backend", async () => {
  const request = async () => {
    throw new Error("must not request Local Backend");
  };
  await assert.rejects(resolveAuthorizedWorkspaceRoot(
    { type: "threadWorkspace", threadId: "thread-1", root: "C:/forged" },
    request,
  ), /invalid workspace file target/);
  await assert.rejects(resolveAuthorizedWorkspaceRoot(
    { type: "unknown", threadId: "thread-1" },
    request,
  ), /invalid workspace file target/);
});

test("rejects Local Backend errors, root-key mismatches, and malformed authority", async () => {
  const target = { type: "threadWorkspace", threadId: "thread-1" };
  await assert.rejects(resolveAuthorizedWorkspaceRoot(
    target,
    async () => response({}, 404),
  ), /workspace file root was rejected/);
  await assert.rejects(resolveAuthorizedWorkspaceRoot(
    target,
    async () => response({ rootKey: "thread:other", canonicalRoot: "C:/managed/w" }),
  ), /workspace file root authority mismatch/);
  await assert.rejects(resolveAuthorizedWorkspaceRoot(
    target,
    async () => response({ rootKey: "thread:thread-1", canonicalRoot: "" }),
  ), /workspace file root authority mismatch/);
  await assert.rejects(resolveAuthorizedWorkspaceRoot(
    target,
    async () => response({
      rootKey: "thread:thread-1",
      canonicalRoot: "C:/managed/w",
      root: "C:/forged",
    }),
  ), /workspace file root authority mismatch/);
});
