import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

const root = new URL("../../../", import.meta.url);
const orchestratorSource = await readFile(new URL(".github/workflows/desktop-release.yml", root), "utf8");
const windowsSource = await readFile(new URL(".github/workflows/desktop-release-windows.yml", root), "utf8");
const macosSource = await readFile(new URL(".github/workflows/desktop-release-macos.yml", root), "utf8");
const orchestrator = parse(orchestratorSource);
const coordinatorJobs = [
  "metadata",
  "verify-matrix",
  "finalize-github",
  "stage-faynosync",
  "publish-faynosync",
];
const macosCoordinator = ["self-hosted", "macOS", "ARM64", "catalyst-signing"];

test("one orchestrator fans out both signed platforms and joins before delivery", () => {
  assert.deepEqual(Object.keys(orchestrator.jobs), [
    "metadata", "windows", "macos", "verify-matrix", "finalize-github",
    "stage-faynosync", "publish-faynosync",
  ]);
  assert.equal(orchestrator.jobs.windows.needs, "metadata");
  assert.equal(orchestrator.jobs.macos.needs, "metadata");
  assert.deepEqual(orchestrator.jobs["verify-matrix"].needs, ["metadata", "windows", "macos"]);
  assert.deepEqual(orchestrator.jobs["finalize-github"].needs, ["metadata", "verify-matrix"]);
  assert.deepEqual(orchestrator.jobs["stage-faynosync"].needs, ["metadata", "finalize-github"]);
  assert.deepEqual(orchestrator.jobs["publish-faynosync"].needs, ["metadata", "stage-faynosync"]);
  assert.doesNotMatch(orchestratorSource, /windows_signing_authorization_id/u);
  assert.match(orchestratorSource, /verify-desktop-required-checks\.mjs/u);
  assert.match(orchestratorSource, /prepare-desktop-github-release\.mjs/u);
  assert.match(orchestratorSource, /finalize-desktop-github-release\.mjs/u);
  assert.match(orchestratorSource, /--windows-thumbprint/u);
  assert.doesNotMatch(orchestratorSource, /actions\/upload-artifact@[\s\S]*simplysign/iu);
});

test("package-only dispatches stop before GitHub finalization and update delivery", () => {
  const input = orchestrator.on.workflow_dispatch.inputs.package_only;
  assert.equal(input.type, "boolean");
  assert.equal(input.default, false);
  assert.equal(orchestrator.jobs["finalize-github"].if, "${{ !inputs.package_only }}");
});

test("all desktop release coordination runs on the macOS self-hosted runner", () => {
  for (const job of coordinatorJobs) {
    assert.deepEqual(orchestrator.jobs[job]["runs-on"], macosCoordinator, job);
  }
  assert.doesNotMatch(orchestratorSource, /runs-on:\s*(?:ubuntu|windows|macos)-/iu);
});

test("release metadata separates check and draft-release credentials", () => {
  const metadata = orchestrator.jobs.metadata.steps.find(({ id }) => id === "metadata");
  assert.equal(metadata.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(metadata.env.RELEASE_TOKEN, "${{ secrets.CATALYST_RELEASE_TOKEN }}");
  assert.match(
    metadata.run,
    /GH_TOKEN="\$RELEASE_TOKEN" node scripts\/release\/github\/prepare-desktop-github-release\.mjs/u,
  );
});

test("platform workflows are reusable, least-privilege, and direct-upload adapters", () => {
  assert.match(windowsSource, /workflow_call:/u);
  assert.match(macosSource, /workflow_call:/u);
  assert.doesNotMatch(windowsSource, /windows_signing_authorization_id/u);
  assert.doesNotMatch(windowsSource, /simplysign-fresh-session\.ps1|Mode Consume/u);
  assert.match(windowsSource, /probe-windows-signing\.ps1/u);
  assert.match(windowsSource, /publish-windows-release\.mjs/u);
  assert.match(macosSource, /publish-macos-release\.mjs/u);
  assert.doesNotMatch(windowsSource, /CATALYST_OSS_|FAYNOSYNC_/u);
  assert.doesNotMatch(macosSource, /CATALYST_OSS_|FAYNOSYNC_/u);
  assert.doesNotMatch(windowsSource, /release create|release edit|--clobber/iu);
  assert.doesNotMatch(macosSource, /release create|release edit|--clobber/iu);
});

test("release packaging never reruns neutral suites or a rescue electron-builder directory build", () => {
  for (const source of [windowsSource, macosSource]) {
    assert.doesNotMatch(source, /(?:^|\s)pnpm test(?:\s|$)/mu);
    assert.doesNotMatch(source, /node --test/u);
    assert.doesNotMatch(source, /electron-builder[\s\S]{0,160}--dir/u);
  }
  assert.equal((windowsSource.match(/build-windows-desktop\.mjs/gu) ?? []).length, 2);
  assert.ok(windowsSource.indexOf("--prepare-only") < windowsSource.indexOf("--sign-only"));
  assert.equal((macosSource.match(/build-macos-desktop\.mjs/gu) ?? []).length, 1);
});
