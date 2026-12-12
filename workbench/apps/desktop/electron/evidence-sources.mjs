// Source lookup is against authorized immutable artifacts, never arbitrary renderer/model paths.
export async function resolveEvidenceSource(
  requestLocalBackend,
  threadId,
  reference,
) {
  if (
    !reference ||
    reference.version !== 1 ||
    typeof threadId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(threadId) ||
    typeof reference.path !== "string" ||
    reference.path.length > 512 ||
    reference.path.includes("\\") ||
    reference.path
      .split("/")
      .some((part) => !part || part === "." || part === "..") ||
    /^[a-z]+:/i.test(reference.path) ||
    !/^[a-f0-9]{64}$/.test(reference.digest)
  )
    throw new Error("Invalid source reference.");
  const response = await requestLocalBackend({
    method: "GET",
    path: "/v1/artifacts",
    headers: [],
  });
  if (
    response?.status !== 200 ||
    typeof response.body !== "string" ||
    response.body.length > 32 * 1024 * 1024
  )
    throw new Error("Source catalog unavailable.");
  const catalog = JSON.parse(
    Buffer.from(response.body, "base64").toString("utf8"),
  );
  const artifact = catalog.data?.find(
    (item) =>
      item.provenance?.threadId === threadId &&
      item.sourceRelativePath === reference.path &&
      item.digest === reference.digest &&
      item.completionStatus === "complete",
  );
  if (!artifact || typeof artifact.materializedPath !== "string")
    throw new Error(
      "The original source snapshot is unavailable. Do not substitute a newer file.",
    );
  const alternatives = catalog.data.filter(
    (item) =>
      item.provenance?.threadId === threadId &&
      item.sourceRelativePath === reference.path &&
      item.digest !== reference.digest &&
      /^[a-f0-9]{64}$/.test(item.digest) &&
      item.completionStatus === "complete",
  );
  const capturedAt =
    Number.isSafeInteger(artifact.finalizedAt) && artifact.finalizedAt > 0
      ? artifact.finalizedAt
      : artifact.createdAt;
  const hasNewerVersion =
    Number.isSafeInteger(capturedAt) &&
    capturedAt > 0 &&
    alternatives.some((item) => {
      const time =
        Number.isSafeInteger(item.finalizedAt) && item.finalizedAt > 0
          ? item.finalizedAt
          : item.createdAt;
      return Number.isSafeInteger(time) && time > capturedAt;
    });
  return {
    artifactId: artifact.id,
    digest: artifact.digest,
    path: artifact.materializedPath,
    name: artifact.name,
    mimeType: artifact.mimeType,
    hasNewerVersion,
    hasOtherVersions: alternatives.length > 0,
  };
}

async function reviewRequest(requestLocalBackend, threadId, source, write) {
  const path = `/v1/desktop/threads/${encodeURIComponent(threadId)}/artifacts/${encodeURIComponent(source.artifactId)}/review`;
  const response = await requestLocalBackend(
    write
      ? {
          method: "POST",
          path,
          headers: [
            ["content-type", "application/json"],
            ["x-catalyst-request-id", write.requestId],
          ],
          body: Buffer.from(
            JSON.stringify({
              digest: source.digest,
              expectedRevision: write.expectedRevision,
              reviewed: write.reviewed,
            }),
          ).toString("base64"),
        }
      : { method: "GET", path: `${path}?digest=${source.digest}`, headers: [] },
  );
  if (typeof response?.body !== "string" || response.body.length > 32768)
    throw new Error("Evidence review state unavailable.");
  const value = JSON.parse(
    Buffer.from(response.body, "base64").toString("utf8"),
  );
  if (response.status !== 200)
    throw new Error(
      value.code === "evidence_review_conflict"
        ? "evidence_review_conflict"
        : "Evidence review state unavailable.",
    );
  if (
    value.artifactId !== source.artifactId ||
    value.digest !== source.digest ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    typeof value.reviewed !== "boolean" ||
    !(
      value.updatedAt === null ||
      (Number.isSafeInteger(value.updatedAt) && value.updatedAt > 0)
    )
  )
    throw new Error("Invalid evidence review state.");
  return {
    artifactId: source.artifactId,
    digest: source.digest,
    review: value,
    hasNewerVersion: source.hasNewerVersion,
    hasOtherVersions: source.hasOtherVersions,
  };
}

export async function readEvidenceStatus(
  requestLocalBackend,
  threadId,
  reference,
) {
  const source = await resolveEvidenceSource(
    requestLocalBackend,
    threadId,
    reference,
  );
  return reviewRequest(requestLocalBackend, threadId, source);
}

export async function setEvidenceReviewed(
  requestLocalBackend,
  threadId,
  reference,
  request,
) {
  if (
    !request ||
    typeof request !== "object" ||
    Object.keys(request).some(
      (key) => !["requestId", "expectedRevision", "reviewed"].includes(key),
    ) ||
    typeof request.requestId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(request.requestId) ||
    !Number.isSafeInteger(request.expectedRevision) ||
    request.expectedRevision < 0 ||
    typeof request.reviewed !== "boolean"
  )
    throw new Error("Invalid human review action.");
  const source = await resolveEvidenceSource(
    requestLocalBackend,
    threadId,
    reference,
  );
  return reviewRequest(requestLocalBackend, threadId, source, request);
}
