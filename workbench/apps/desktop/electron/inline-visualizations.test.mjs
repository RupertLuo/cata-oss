import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  readVisualizationArtifact,
  validateVisualizationReference,
  INLINE_VIS_CSP,
} from "./inline-visualizations.mjs";
test("visualization reads only an owned completed immutable snapshot and verifies bytes", async () => {
  const bytes = Buffer.from("<html><button>筛选</button></html>");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const reference = {
    version: 1,
    path: "charts/revenue.html",
    digest,
    title: "营收",
  };
  const artifact = {
    id: "artifact",
    name: "revenue.html",
    sourceRelativePath: reference.path,
    digest,
    size: bytes.length,
    completionStatus: "complete",
    provenance: { threadId: "owned" },
  };
  const calls = [];
  const backend = async (path) => {
    calls.push(path.path);
    return {
      status: 200,
      body: Buffer.from(
        JSON.stringify(
          path.path === "/v1/artifacts"
            ? { data: [artifact] }
            : {
                artifactId: "artifact",
                digest,
                contentBase64: bytes.toString("base64"),
              },
        ),
      ).toString("base64"),
    };
  };
  assert.equal(
    (await readVisualizationArtifact(backend, "owned", reference)).html,
    bytes.toString(),
  );
  assert.deepEqual(calls, ["/v1/artifacts", "/v1/artifacts/artifact/content"]);
  await assert.rejects(
    readVisualizationArtifact(backend, "foreign", reference),
    /not ready/,
  );
  await assert.rejects(
    readVisualizationArtifact(backend, "owned", {
      ...reference,
      digest: "0".repeat(64),
    }),
    /not ready/,
  );
  artifact.completionStatus = "incomplete";
  await assert.rejects(
    readVisualizationArtifact(backend, "owned", reference),
    /not ready/,
  );
  artifact.completionStatus = "complete";
  artifact.size++;
  await assert.rejects(
    readVisualizationArtifact(backend, "owned", reference),
    /integrity/,
  );
  for (const path of [
    "../revenue.html",
    "/revenue.html",
    "file:revenue.html",
    "charts/../revenue.html",
    "charts\\revenue.html",
  ])
    assert.throws(
      () => validateVisualizationReference({ ...reference, path }),
      /Invalid/,
    );
  assert.throws(
    () => validateVisualizationReference({ ...reference, html: "<script>" }),
    /Invalid/,
  );
  assert.match(INLINE_VIS_CSP, /connect-src 'none'/);
  assert.match(INLINE_VIS_CSP, /sandbox allow-scripts/);
});
