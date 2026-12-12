// Boundary: resolves typed workspace identities through Cata Local Backend before host file access.

import { localBackendRequest } from "./local-backend-process.mjs";

export async function resolveAuthorizedWorkspaceRoot(
  target,
  request = localBackendRequest,
) {
  const keys = target && typeof target === "object"
    ? Object.keys(target).sort()
    : [];
  let kind;
  let id;
  let expectedKey;
  if (
    target?.type === "threadWorkspace"
    && keys.join(",") === "threadId,type"
    && typeof target.threadId === "string"
    && target.threadId.length > 0
  ) {
    kind = "thread";
    id = target.threadId;
    expectedKey = `thread:${id}`;
  } else if (
    target?.type === "project"
    && keys.join(",") === "projectId,type"
    && typeof target.projectId === "string"
    && target.projectId.length > 0
  ) {
    kind = "project";
    id = target.projectId;
    expectedKey = `project:${id}`;
  } else {
    throw new Error("invalid workspace file target");
  }

  const response = await request({
    method: "GET",
    path: `/v1/file-roots/${kind}/${encodeURIComponent(id)}/host-root`,
    headers: [["accept", "application/json"]],
  });
  if (
    !Number.isInteger(response?.status)
    || response.status < 200
    || response.status >= 300
  ) {
    throw new Error("workspace file root was rejected");
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(response.body, "base64").toString("utf8"));
  } catch {
    throw new Error("workspace file root authority mismatch");
  }
  const payloadKeys = payload && typeof payload === "object"
    ? Object.keys(payload).sort().join(",")
    : "";
  if (
    payloadKeys !== "canonicalRoot,rootKey"
    || payload.rootKey !== expectedKey
    || typeof payload.canonicalRoot !== "string"
    || payload.canonicalRoot.length === 0
  ) {
    throw new Error("workspace file root authority mismatch");
  }
  return payload.canonicalRoot;
}
