import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

const root = new URL("../../", import.meta.url);
const source = await readFile(
  new URL(".github/workflows/desktop-release-delivery-recovery.yml", root),
  "utf8",
);
const workflow = parse(source);

function runCommands(job) {
  return job.steps.flatMap((step) => typeof step.run === "string" ? [step.run] : []);
}

test("delivery recovery reuses an immutable release without rebuilding either platform", () => {
  assert.deepEqual(Object.keys(workflow.jobs), [
    "repair-macos-evidence",
    "finalize-github",
    "stage-faynosync",
    "publish-faynosync",
  ]);
  assert.equal(workflow.jobs["finalize-github"].needs, "repair-macos-evidence");
  assert.equal(workflow.jobs["stage-faynosync"].needs, "finalize-github");
  assert.equal(workflow.jobs["publish-faynosync"].needs, "stage-faynosync");
  assert.match(source, /git rev-list -n 1 "refs\/tags\/\$RELEASE_TAG"/u);
  assert.match(source, /scripts\/release\/github\/finalize-desktop-github-release\.mjs/u);
  assert.equal(
    source.match(/scripts\/release\/faynosync\/stage-faynosync-release\.mjs/gu)?.length,
    2,
  );
  assert.match(source, /scripts\/release\/faynosync\/publish-faynosync-release\.mjs/u);
  assert.doesNotMatch(
    source,
    /scripts\/release\/(?:finalize-desktop-github|stage-faynosync|publish-faynosync)-release\.mjs/u,
  );
  assert.doesNotMatch(source, /desktop-release-(?:windows|macos)\.yml/u);
  assert.doesNotMatch(source, /electron:pack|(?:^|\s)electron-builder\s+--/mu);
});

test("delivery recovery repairs only the malformed macOS evidence from Apple history", () => {
  const repairJob = workflow.jobs["repair-macos-evidence"];
  const commands = runCommands(repairJob).join("\n");
  const credentialStep = repairJob.steps.find(({ name }) => name === "Import ephemeral Apple credentials");
  assert.match(credentialStep.env.APPLE_SIGNING_IDENTITY, /^Developer ID Application:/u);
  assert.match(commands, /bash scripts\/release\/desktop\/import-apple-signing-credentials\.sh/u);
  assert.match(commands, /bash scripts\/release\/desktop\/remove-apple-signing-credentials\.sh/u);
  assert.doesNotMatch(commands, /bash scripts\/release\/(?:import|remove)-apple-signing-credentials\.sh/u);
  assert.match(commands, /notarytool history/u);
  assert.match(commands, /repair-macos-release-evidence\.mjs/u);
  assert.match(commands, /stapler validate/u);
  assert.match(commands, /spctl.*--type open/su);
  assert.match(commands, /gh release upload.*--clobber/su);
  assert.match(commands, /macos-signing-notarization-report\.json/u);
  assert.match(commands, /desktop-release-assets-darwin-arm64\.json/u);
  assert.doesNotMatch(commands, /Catalyst-Preview-.*(?:zip|electron:pack)/u);
});

test("delivery recovery installs coordinator dependencies before running release scripts", () => {
  for (const name of ["finalize-github", "stage-faynosync", "publish-faynosync"]) {
    const commands = runCommands(workflow.jobs[name]).join("\n");
    assert.match(commands, /corepack prepare pnpm@11\.7\.0 --activate/u, name);
    assert.match(commands, /pnpm install --frozen-lockfile --ignore-scripts/u, name);
  }
});

test("delivery recovery separates upload and publication credentials", () => {
  assert.match(source, /FAYNOSYNC_TOKEN:\s*\$\{\{ secrets\.FAYNOSYNC_UPLOAD_TOKEN \}\}/u);
  assert.match(source, /FAYNOSYNC_TOKEN:\s*\$\{\{ secrets\.FAYNOSYNC_PUBLISH_TOKEN \}\}/u);
  assert.match(source, /FAYNOSYNC_URL:\s*https:\/\/updates-api\.wisetokenai\.com/u);
  assert.match(source, /FAYNOSYNC_ACCOUNT:\s*updates/u);
  const publishStep = workflow.jobs["publish-faynosync"].steps.find(({ name }) => name === "Publish verified FaynoSync release");
  assert.equal(publishStep.env.FAYNOSYNC_TOKEN, "${{ secrets.FAYNOSYNC_PUBLISH_TOKEN }}");
  assert.doesNotMatch(source, /secrets\.FAYNOSYNC_(?:TOKEN|URL|ACCOUNT)/u);
});

test("delivery recovery executes reviewed mainline recovery code while binding the old tag commit", () => {
  for (const name of ["repair-macos-evidence", "finalize-github", "stage-faynosync", "publish-faynosync"]) {
    const checkout = workflow.jobs[name].steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
    assert.equal(checkout.with.ref, "${{ github.sha }}", name);
  }
  assert.match(source, /test "\$\(git rev-parse HEAD\)" = "\$RECOVERY_COMMIT"/u);
  assert.match(source, /test "\$\(git rev-list -n 1 "refs\/tags\/\$RELEASE_TAG"\)" = "\$RELEASE_COMMIT"/u);
});
