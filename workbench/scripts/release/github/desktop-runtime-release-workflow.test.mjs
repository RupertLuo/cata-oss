import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

const root = new URL("../../../", import.meta.url);

test("desktop Runtime workflow is verify-only by default and plans before heavy matrices", async () => {
  const workflow = await readFile(
    new URL(".github/workflows/desktop-runtime-components.yml", root),
    "utf8",
  );
  const document = parse(workflow);
  const commitStep = document.jobs.plan.steps.find(
    (step) => step.name === "Require the exact immutable workflow commit",
  );
  assert.match(workflow, /workflow_dispatch:[\s\S]*release_ref:[\s\S]*required: true/u);
  assert.equal(commitStep.env.RELEASE_COMMIT, "${{ inputs.release_ref }}");
  assert.match(commitStep.run, /\[\[ "\$RELEASE_COMMIT" =~ \^\[0-9a-f\]\{40\}\$ \]\]/u);
  assert.match(commitStep.run, /test "\$\(git rev-parse HEAD\)" = "\$RELEASE_COMMIT"/u);
  for (const job of Object.values(document.jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.run === "string") {
        assert.doesNotMatch(
          step.run,
          /\$\{\{ inputs\.release_ref \}\}/u,
          "workflow inputs must enter command steps through environment variables",
        );
      }
    }
  }
  assert.match(
    workflow,
    /mode:[\s\S]*default: verify-only[\s\S]*options:[\s\S]*- verify-only[\s\S]*- bootstrap-canary[\s\S]*- publish/u,
  );
  assert.match(workflow, /^permissions:\s*\n\s+contents: read/mu);
  assert.match(workflow, /jobs:[\s\S]*plan:[\s\S]*plan-desktop-runtime-components\.mjs/u);
  assert.match(workflow, /verify-desktop-runtime-oss\.mjs --verify-only/u);
  assert.match(workflow, /scripts\/release\/stage-desktop-runtime-component\.mjs/u);
  assert.doesNotMatch(workflow, /catalyst-codex-private|desktop-bundled-source\.lock\.json/u);
  assert.match(
    workflow,
    /name: Bootstrap the fixed immutable preflight Canary[\s\S]*if: inputs\.mode == 'bootstrap-canary'[\s\S]*bootstrap-desktop-runtime-oss\.mjs --bootstrap-canary/u,
  );
  assert.ok(
    workflow.indexOf("bootstrap-desktop-runtime-oss.mjs --bootstrap-canary")
      < workflow.indexOf("verify-desktop-runtime-oss.mjs --verify-only"),
    "bootstrap mode must immediately prove the Canary through the zero-write verifier",
  );
  assert.ok(
    (workflow.match(/if: inputs\.mode != 'bootstrap-canary'/gu) ?? []).length >= 2,
    "bootstrap mode must skip component planning and matrices",
  );
  assert.match(workflow, /fromJSON\(needs\.plan\.outputs\.(?:windows|macos)_matrix\)/u);
  assert.match(workflow, /matrix:[\s\S]*component/u);
  assert.match(workflow, /stage-desktop-runtime-component\.mjs[\s\S]*--component "\$\{\{ matrix\.component/u);
  assert.match(workflow, /publish-desktop-runtime-components\.mjs[\s\S]*--component \$\{\{ matrix\.component/u);
  assert.match(workflow, /Regenerate the immutable Windows component inputs/u);
  assert.match(workflow, /Regenerate the immutable macOS component inputs/u);
  assert.match(workflow, /--publish-coordination-fragment/u);
  assert.match(workflow, /--fetch-coordination/u);
  assert.doesNotMatch(workflow, /actions\/(?:upload|download)-artifact/u);
  assert.doesNotMatch(workflow, /runtime(?:-release)?\.(?:zip|tar|tar\.gz)/iu);
});

test("OSS credentials are scoped only to preflight and publication steps", async () => {
  const workflow = await readFile(
    new URL(".github/workflows/desktop-runtime-components.yml", root),
    "utf8",
  );
  const document = parse(workflow);
  const allowed = new Map([
    ["plan", [
      "Bootstrap the fixed immutable preflight Canary",
      "Verify OSS policy without mutating WORM storage",
    ]],
    ["windows", ["Verify or publish one immutable component fragment"]],
    ["macos", ["Verify or publish one immutable component fragment"]],
  ]);
  const credentialKeys = [
    "CATALYST_OSS_ACCESS_KEY_ID",
    "CATALYST_OSS_ACCESS_KEY_SECRET",
    "CATALYST_OSS_BUCKET",
    "CATALYST_OSS_ENDPOINT",
  ];
  for (const [jobName, job] of Object.entries(document.jobs)) {
    assert.equal(job.env?.CATALYST_OSS_ACCESS_KEY_ID, undefined);
    assert.equal(job.env?.CATALYST_OSS_ACCESS_KEY_SECRET, undefined);
    const credentialSteps = job.steps.filter(
      (step) => credentialKeys.some((key) => step.env?.[key] !== undefined),
    );
    assert.deepEqual(
      credentialSteps.map(({ name }) => name),
      allowed.get(jobName) ?? [],
    );
    for (const step of credentialSteps) {
      assert.deepEqual(
        credentialKeys.filter((key) => step.env[key] !== undefined),
        credentialKeys,
      );
    }
  }
});

test("desktop Runtime coordination uses only the macOS self-hosted runner", async () => {
  const workflow = await readFile(
    new URL(".github/workflows/desktop-runtime-components.yml", root),
    "utf8",
  );
  const plan = workflow.slice(workflow.indexOf("  plan:"), workflow.indexOf("  windows:"));
  const finalizer = workflow.slice(workflow.indexOf("  finalize:"));
  const coordinator = /runs-on: \[self-hosted, macOS, ARM64, catalyst-signing\]/u;
  assert.match(plan, coordinator);
  assert.match(finalizer, coordinator);
  assert.doesNotMatch(workflow, /runs-on:\s*(?:ubuntu|windows|macos)-/iu);
});

test("Windows and macOS publish independently and only the finalizer can open the lock PR", async () => {
  const workflow = await readFile(
    new URL(".github/workflows/desktop-runtime-components.yml", root),
    "utf8",
  );
  const windows = workflow.slice(workflow.indexOf("  windows:"), workflow.indexOf("  macos:"));
  const macos = workflow.slice(workflow.indexOf("  macos:"), workflow.indexOf("  finalize:"));
  const finalizer = workflow.slice(workflow.indexOf("  finalize:"));
  assert.match(windows, /runs-on: \$\{\{ matrix\.runner \}\}/u);
  assert.match(macos, /runs-on: \$\{\{ matrix\.runner \}\}/u);
  assert.doesNotMatch(windows, /needs:\s*macos/u);
  assert.doesNotMatch(macos, /needs:\s*windows/u);
  assert.match(finalizer, /needs:\s*\[plan, windows, macos\]/u);
  assert.match(finalizer, /permissions:[\s\S]*contents: write[\s\S]*pull-requests: write/u);
  assert.match(finalizer, /merge-desktop-runtime-lock-fragments\.mjs/u);
  assert.match(finalizer, /create-desktop-runtime-lock-pr\.mjs --base main --workflow-commit "\$RELEASE_COMMIT"/u);
  assert.doesNotMatch(windows + macos, /pull-requests: write/u);
});

test("changed model bytes are materialized only when needed and verified before publication", async () => {
  const workflow = await readFile(
    new URL(".github/workflows/desktop-runtime-components.yml", root),
    "utf8",
  );
  const publisher = await readFile(
    new URL("scripts/release/publish-desktop-runtime-components.mjs", root),
    "utf8",
  );
  const windows = workflow.slice(workflow.indexOf("  windows:"), workflow.indexOf("  macos:"));
  const macos = workflow.slice(workflow.indexOf("  macos:"), workflow.indexOf("  finalize:"));
  assert.match(windows, /matrix\.decision == 'build' && matrix\.component == 'funasr'[\s\S]*materialize-funasr-runtime\.mjs/u);
  assert.match(macos, /matrix\.decision == 'build' && matrix\.component == 'funasr'[\s\S]*materialize-funasr-runtime\.mjs/u);
  assert.match(windows, /actions\/setup-python@[0-9a-f]{40}[\s\S]*python-version: \$\{\{ env\.PYTHON_VERSION \}\}[\s\S]*platform\.python_version\(\) == '3\.12\.13'/u);
  assert.match(macos, /actions\/setup-python@[0-9a-f]{40}[\s\S]*python-version: \$\{\{ env\.PYTHON_VERSION \}\}[\s\S]*platform\.python_version\(\) == '3\.12\.13'/u);
  assert.match(windows, /process\.platform !== 'win32' \|\| process\.arch !== 'x64'/u);
  assert.match(macos, /process\.platform !== 'darwin' \|\| process\.arch !== 'arm64'/u);
  assert.match(windows, /Package verified Windows model bytes[\s\S]*package-desktop-runtime-component\.mjs/u);
  assert.match(macos, /Package verified macOS model bytes[\s\S]*package-desktop-runtime-component\.mjs/u);
  assert.match(windows, /Package verified Windows model bytes[\s\S]*CATALYST_PYTHON: python\s/u);
  assert.match(macos, /Package verified macOS model bytes[\s\S]*CATALYST_PYTHON: python3\s/u);
  assert.doesNotMatch(windows, /sign-windows-runtime-components\.ps1/u);
  assert.match(publisher, /prepareDataOnlyRuntimeComponentEvidence/u);
  assert.match(workflow, /--cache-root "\$env:RUNNER_TEMP\/runtime-cache\/funasr"/u);
  assert.match(workflow, /--cache-root "\$RUNNER_TEMP\/runtime-cache\/funasr"/u);
});

test("desktop release consumes an already-reviewed Runtime lock before tagging", async () => {
  const script = await readFile(
    new URL("scripts/release/release-desktop.ps1", root),
    "utf8",
  );
  assert.match(script, /runtime\/desktop-runtime\.lock\.json/u);
  assert.match(script, /verify-desktop-release-inputs\.mjs/u);
  assert.match(script, /--release-status", "cross-platform-complete"/u);
  assert.doesNotMatch(script, /desktop-runtime-components\.yml/u);
  assert.doesNotMatch(script, /publish-desktop-runtime-components/u);
  assert.ok(
    script.indexOf("verify-desktop-release-inputs.mjs") < script.indexOf('"tag", "-a"'),
    "the reviewed Runtime lock must be verified before the desktop tag is created",
  );
});
