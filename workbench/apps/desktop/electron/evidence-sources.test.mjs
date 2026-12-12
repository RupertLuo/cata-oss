import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveEvidenceSource,
  readEvidenceStatus,
  setEvidenceReviewed,
} from "./evidence-sources.mjs";

const digest = "a".repeat(64);
const reference = { version: 1, path: "research/report.pdf", digest };
function backend(items) {
  return async (request) => {
    assert.equal(request.path, "/v1/artifacts");
    return {
      status: 200,
      body: Buffer.from(JSON.stringify({ data: items })).toString("base64"),
    };
  };
}
const artifact = {
  id: "snapshot",
  provenance: { threadId: "thread-1" },
  sourceRelativePath: reference.path,
  digest,
  completionStatus: "complete",
  materializedPath: "/snapshot/report.pdf",
};
test("source identity includes task, completed capture, path and digest", async () => {
  const result = await resolveEvidenceSource(
    backend([artifact]),
    "thread-1",
    reference,
  );
  assert.equal(result.path, artifact.materializedPath);
  for (const changed of [
    { digest: "b".repeat(64) },
    { provenance: { threadId: "foreign" } },
    { completionStatus: "partial" },
    { sourceRelativePath: "other.pdf" },
  ]) {
    await assert.rejects(
      resolveEvidenceSource(
        backend([{ ...artifact, ...changed }]),
        "thread-1",
        reference,
      ),
      /original source snapshot/,
    );
  }
});
test("untrusted source paths never reach the catalog", async () => {
  for (const path of [
    "../report.pdf",
    "/report.pdf",
    "file:report.pdf",
    "a\\report.pdf",
    "a//report.pdf",
  ]) {
    await assert.rejects(
      resolveEvidenceSource(() => assert.fail("must not query"), "thread-1", {
        ...reference,
        path,
      }),
      /Invalid/,
    );
  }
});

test("new-version hints require a later capture of the same source and preserve the original snapshot", async () => {
  const original = { ...artifact, finalizedAt: 100 };
  const later = {
    ...artifact,
    id: "new",
    digest: "b".repeat(64),
    finalizedAt: 200,
    materializedPath: "/new/report.pdf",
  };
  const result = await resolveEvidenceSource(
    backend([later, original]),
    "thread-1",
    reference,
  );
  assert.equal(result.hasNewerVersion, true);
  assert.equal(result.path, artifact.materializedPath);
  assert.equal(result.artifactId, artifact.id);
  for (const changed of [
    { finalizedAt: 50 },
    { finalizedAt: 100 },
    { finalizedAt: undefined },
  ]) {
    const current = await resolveEvidenceSource(
      backend([original, { ...later, ...changed }]),
      "thread-1",
      reference,
    );
    assert.equal(current.hasNewerVersion, false);
    assert.equal(current.hasOtherVersions, true);
  }
  for (const changed of [
    { provenance: { threadId: "foreign" } },
    { sourceRelativePath: "other.pdf" },
    { completionStatus: "incomplete" },
  ]) {
    const current = await resolveEvidenceSource(
      backend([original, { ...later, ...changed }]),
      "thread-1",
      reference,
    );
    assert.equal(current.hasOtherVersions, false);
  }
});

test("manual review uses the authorized artifact identity and sends only explicit human intent", async () => {
  const calls = [];
  const request = async (value) => {
    calls.push(value);
    if (value.path === "/v1/artifacts") return backend([artifact])(value);
    return {
      status: 200,
      body: Buffer.from(
        JSON.stringify({
          artifactId: "snapshot",
          digest,
          revision: value.method === "POST" ? 1 : 0,
          reviewed: value.method === "POST",
          updatedAt: value.method === "POST" ? 100 : null,
        }),
      ).toString("base64"),
    };
  };
  const initial = await readEvidenceStatus(request, "thread-1", reference);
  assert.equal(initial.review.reviewed, false);
  const result = await setEvidenceReviewed(request, "thread-1", reference, {
    requestId: "manual-1",
    expectedRevision: 0,
    reviewed: true,
  });
  assert.equal(result.review.reviewed, true);
  const mutation = calls.find((call) => call.method === "POST");
  assert.equal(
    mutation.path,
    "/v1/desktop/threads/thread-1/artifacts/snapshot/review",
  );
  assert.deepEqual(mutation.headers, [
    ["content-type", "application/json"],
    ["x-catalyst-request-id", "manual-1"],
  ]);
  assert.deepEqual(
    JSON.parse(Buffer.from(mutation.body, "base64").toString()),
    { digest, expectedRevision: 0, reviewed: true },
  );
  await assert.rejects(
    setEvidenceReviewed(
      () => assert.fail("no request"),
      "thread-1",
      reference,
      {
        requestId: "manual-2",
        expectedRevision: 0,
        reviewed: true,
        modelVerified: true,
      },
    ),
    /Invalid human/,
  );
});

test("review responses cannot substitute a different artifact or digest", async () => {
  for (const invalid of [
    { artifactId: "foreign", digest },
    { artifactId: "snapshot", digest: "b".repeat(64) },
  ]) {
    await assert.rejects(
      readEvidenceStatus(
        async (request) =>
          request.path === "/v1/artifacts"
            ? backend([artifact])(request)
            : {
                status: 200,
                body: Buffer.from(
                  JSON.stringify({
                    ...invalid,
                    revision: 1,
                    reviewed: true,
                    updatedAt: 100,
                  }),
                ).toString("base64"),
              },
        "thread-1",
        reference,
      ),
      /Invalid evidence review/,
    );
  }
});
