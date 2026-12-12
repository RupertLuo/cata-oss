import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

const root = new URL("../../", import.meta.url);
const source = await readFile(
  new URL(".github/workflows/desktop-release-faynosync-publish-recovery.yml", root),
  "utf8",
);
const workflow = parse(source);

test("FaynoSync publication recovery changes only the verified staged release", () => {
  assert.deepEqual(Object.keys(workflow.jobs), ["publish-faynosync"]);
  const job = workflow.jobs["publish-faynosync"];
  assert.deepEqual(job["runs-on"], ["self-hosted", "macOS", "ARM64", "catalyst-signing"]);
  assert.equal(job.environment, "desktop-release");
  assert.match(source, /git rev-list -n 1 "refs\/tags\/\$RELEASE_TAG"/u);
  assert.match(source, /publish-faynosync-release\.mjs/u);
  assert.match(source, /FAYNOSYNC_TOKEN:\s*\$\{\{ secrets\.FAYNOSYNC_PUBLISH_TOKEN \}\}/u);
  assert.doesNotMatch(source, /electron:pack|desktop-release-(?:windows|macos)\.yml|repair-macos|stage-faynosync/iu);
});

test("FaynoSync publication recovery executes reviewed mainline code against the old tag contract", () => {
  const checkout = workflow.jobs["publish-faynosync"].steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with.ref, "${{ github.sha }}");
  assert.match(source, /test "\$\(git rev-parse HEAD\)" = "\$RECOVERY_COMMIT"/u);
  assert.match(source, /desktop-release-expected\.json/u);
  assert.match(source, /desktop-release-assets-\*\.json/u);
});
