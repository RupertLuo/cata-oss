import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

const source = await readFile(new URL("../../../.github/workflows/desktop-release-operator.yml", import.meta.url), "utf8");
const workflow = parse(source);
const job = workflow.jobs.operator;

test("remote operator requires the protected interactive Windows runner and exact main identity", () => {
  assert.deepEqual(job["runs-on"], ["self-hosted", "Windows", "X64", "catalyst-signing"]);
  assert.equal(job.environment, "desktop-release");
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ["expected_commit"]);
  assert.match(job.steps[0].run, /KELLENSTRIX-workbench-release/u);
  assert.match(job.steps[0].run, /\$sessionId -eq 0/u);
  assert.match(job.steps[0].run, /\[Environment\]::UserInteractive/u);
  const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with.ref, "main");
  assert.equal(checkout.with["persist-credentials"], false);
});

test("remote transport preserves required CI and delegates all release mutations to the existing entrypoint", () => {
  const checks = job.steps.findIndex((step) => step.run?.includes("verify-desktop-required-checks.mjs"));
  const dispatch = job.steps.findIndex((step) => step.run?.includes("pwsh -NoProfile -File scripts/release/release-desktop.ps1"));
  assert.ok(checks > 0 && dispatch > checks);
  assert.match(job.steps[checks].run, /\$head -ne \$env:EXPECTED_COMMIT/u);
  assert.match(job.steps[checks].run, /\$head -ne \$env:GITHUB_SHA/u);
  assert.match(job.steps[checks].run, /if \(\$LASTEXITCODE -ne 0\) \{ throw/u);
  assert.equal(job.steps[dispatch].env.GH_TOKEN, "${{ secrets.CATALYST_RELEASE_TOKEN }}");
  assert.match(job.steps[dispatch].run, /credential\.https:\/\/github\.com\.helper/u);
  assert.doesNotMatch(source, /git (?:push|tag)|workflow run|--clobber|reset --hard|gh auth setup-git/u);
  assert.doesNotMatch(source, /desktop-release-(?:windows|macos)\.yml|IsWindows\s*=/u);
});
