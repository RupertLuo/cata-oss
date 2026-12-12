import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const workflowUrl = new URL("../../../.github/workflows/desktop-runtime-oss-cleanup.yml", import.meta.url);

test("desktop Runtime OSS cleanup is a reviewed manual two-phase workflow", async () => {
  const workflow = await readFile(workflowUrl, "utf8");
  assert.match(workflow, /workflow_dispatch:/u);
  assert.match(workflow, /default: audit/u);
  assert.match(workflow, /options:\s*\n\s*- audit\s*\n\s*- apply/u);
  assert.match(workflow, /environment: desktop-release/u);
  assert.match(workflow, /ref: \$\{\{ inputs\.release_ref \}\}/u);
  assert.match(workflow, /git rev-parse HEAD/u);
  assert.match(workflow, /--mode "\$\{\{ inputs\.mode \}\}"/u);
  assert.match(workflow, /--confirm-digest/u);
  assert.match(workflow, /--expected-keys-json/u);
  assert.match(workflow, /actions\/upload-artifact@[0-9a-f]{40}/u);
  assert.doesNotMatch(workflow, /delete-prefix|deleteMulti|rm -rf/u);
});
