import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  componentFingerprint,
  componentInputDocument,
  desktopComponentNames,
} from "../desktop-component-inputs.mjs";
import { stageDesktopComponent } from "../stage-desktop-component.mjs";

const digest = (character) => character.repeat(64);

function inputFixture(component, overrides = {}) {
  return componentInputDocument({
    platform: overrides.platform ?? "windows-x64",
    component,
    lockedSources: {
      repositoryCommit: "ignored repository provenance",
      desktopVersion: "9.9.9",
      node: { version: "24.14.0", archiveSha256: digest("1") },
      pandoc: { version: "3.10", archiveSha256: digest("2") },
      funasr: { version: "0.1.0-rc.14", manifestSha256: digest("3") },
      ...overrides.lockedSources,
    },
    scriptDigests: {
      node: [digest("4")],
      pandoc: [digest("5")],
      funasr: [digest("6")],
      ...overrides.scriptDigests,
    },
    toolchain: {
      node: { archiveTool: "powershell-5.1" },
      pandoc: { archiveTool: "powershell-5.1" },
      funasr: { archiveTool: "python-3.12" },
      ...overrides.toolchain,
    },
    signingPolicy: {
      node: { mode: "upstream-authenticode" },
      pandoc: { mode: "upstream-authenticode" },
      funasr: { mode: "preserve-upstream" },
      ...overrides.signingPolicy,
    },
    archivePolicy: {
      node: { format: "zip", timestamp: "1980-01-01T00:00:00Z" },
      pandoc: { format: "zip", timestamp: "1980-01-01T00:00:00Z" },
      funasr: { format: "zip", timestamp: "1980-01-01T00:00:00Z" },
      ...overrides.archivePolicy,
    },
  });
}

test("desktop component sets are exact and stable", () => {
  assert.deepEqual(
    desktopComponentNames("windows-x64"),
    ["funasr", "node", "pandoc", "powershell", "python"],
  );
  assert.deepEqual(
    desktopComponentNames("darwin-arm64"),
    ["funasr", "node", "pandoc", "python"],
  );
  assert.deepEqual(
    desktopComponentNames("darwin-x64"),
    ["funasr", "node", "pandoc", "python"],
  );
  assert.throws(() => inputFixture("officecli"), /not available/u);
  assert.throws(() => desktopComponentNames("linux-x64"), /unsupported desktop platform/u);
});

test("component input documents are canonical and isolate irrelevant inputs", () => {
  const baseline = inputFixture("node");
  assert.deepEqual(Object.keys(baseline), [
    "archivePolicy",
    "component",
    "lockedSource",
    "platform",
    "schemaVersion",
    "scriptDigests",
    "signingPolicy",
    "toolchain",
  ]);
  assert.equal(JSON.stringify(baseline), JSON.stringify(inputFixture("node")));

  const irrelevant = inputFixture("node", {
    lockedSources: {
      repositoryCommit: "another commit",
      desktopVersion: "100.0.0",
      funasr: { version: "different" },
    },
    scriptDigests: { funasr: [digest("b")] },
  });
  assert.equal(componentFingerprint(irrelevant), componentFingerprint(baseline));

  const changedNode = inputFixture("node", {
    lockedSources: { node: { version: "24.15.0", archiveSha256: digest("1") } },
  });
  assert.notEqual(componentFingerprint(changedNode), componentFingerprint(baseline));

  const changedSigning = inputFixture("node", {
    signingPolicy: { node: { mode: "release-resign" } },
  });
  assert.notEqual(componentFingerprint(changedSigning), componentFingerprint(baseline));

  const changedArchive = inputFixture("node", {
    archivePolicy: { node: { format: "tar", timestamp: "1980-01-01T00:00:00Z" } },
  });
  assert.notEqual(componentFingerprint(changedArchive), componentFingerprint(baseline));
  assert.match(componentFingerprint(baseline), /^[0-9a-f]{64}$/u);
});

test("component fingerprints reject non-canonical values", () => {
  assert.throws(() => componentFingerprint({ value: undefined }), /canonical JSON/u);
  assert.throws(() => componentFingerprint({ value: Number.NaN }), /canonical JSON/u);
});

async function stagingFixture(component, { fail = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-component-stage-"));
  const output = path.join(root, "output");
  const calls = [];
  const operations = {
    async verifySource(options) {
      calls.push(`verify:${options.component}`);
    },
    async prepareDocument(options) {
      calls.push(`document:${options.component}`);
      await mkdir(path.join(options.destination, options.component), { recursive: true });
      await writeFile(path.join(options.destination, options.component, "tool"), "verified\n");
      if (fail) throw new Error("synthetic staging interruption");
    },
    async preparePython(options) {
      calls.push("python");
      await mkdir(path.join(options.destination, "python"), { recursive: true });
      await writeFile(path.join(options.destination, "python", "python"), "verified\n");
    },
    async preparePowerShell(options) {
      calls.push("powershell");
      await mkdir(path.join(options.destination, "powershell"), { recursive: true });
      await writeFile(path.join(options.destination, "powershell", "pwsh"), "verified\n");
    },
    async prepareFunAsr(options) {
      calls.push("funasr");
      await mkdir(path.join(options.destination, "funasr"), { recursive: true });
      await writeFile(path.join(options.destination, "funasr", "model"), "verified\n");
    },
  };
  const inputDocument = inputFixture(component);
  return { root, output, calls, operations, inputDocument };
}

test("pandoc staging cannot reach unrelated component preparers", async () => {
  const fixture = await stagingFixture("pandoc");
  try {
    await stageDesktopComponent({
      platform: "windows-x64",
      component: "pandoc",
      output: fixture.output,
      cacheRoot: path.join(fixture.root, "cache"),
      inputDocument: fixture.inputDocument,
      operations: fixture.operations,
    });
    assert.deepEqual(fixture.calls, ["verify:pandoc", "document:pandoc"]);
    assert.deepEqual((await readFile(path.join(fixture.output, "component-input.json"), "utf8")).endsWith("\n"), true);
    assert.equal(await readFile(path.join(fixture.output, "pandoc", "tool"), "utf8"), "verified\n");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("funasr staging cannot reach any Runtime preparer", async () => {
  const fixture = await stagingFixture("funasr");
  try {
    await stageDesktopComponent({
      platform: "windows-x64",
      component: "funasr",
      output: fixture.output,
      cacheRoot: path.join(fixture.root, "cache"),
      funasrRoot: path.join(fixture.root, "preverified-funasr"),
      inputDocument: fixture.inputDocument,
      operations: fixture.operations,
    });
    assert.deepEqual(fixture.calls, ["verify:funasr", "funasr"]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("cache hits still verify sources and skip staging", async () => {
  const fixture = await stagingFixture("pandoc");
  try {
    const options = {
      platform: "windows-x64",
      component: "pandoc",
      output: fixture.output,
      cacheRoot: path.join(fixture.root, "cache"),
      inputDocument: fixture.inputDocument,
      operations: fixture.operations,
    };
    await stageDesktopComponent(options);
    await stageDesktopComponent(options);
    assert.deepEqual(fixture.calls, ["verify:pandoc", "document:pandoc", "verify:pandoc"]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("macOS staging preserves a relative symbolic link that resolves inside the component", async () => {
  const fixture = await stagingFixture("pandoc");
  const inputDocument = inputFixture("pandoc", { platform: "darwin-arm64" });
  const operations = {
    ...fixture.operations,
    async prepareDocument(options) {
      await mkdir(path.join(options.destination, options.component, "bin"), { recursive: true });
      await writeFile(path.join(options.destination, options.component, "bin", "tool-real"), "verified\n");
      await symlink("tool-real", path.join(options.destination, options.component, "bin", "tool"));
    },
  };
  try {
    await stageDesktopComponent({
      platform: "darwin-arm64",
      component: "pandoc",
      output: fixture.output,
      cacheRoot: path.join(fixture.root, "cache"),
      inputDocument,
      operations,
    });
    assert.equal(await readFile(path.join(fixture.output, "pandoc", "bin", "tool"), "utf8"), "verified\n");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("macOS staging rejects a relative symbolic link that escapes the component", async () => {
  const fixture = await stagingFixture("pandoc");
  const inputDocument = inputFixture("pandoc", { platform: "darwin-arm64" });
  const outside = path.join(fixture.root, "outside-tool");
  const operations = {
    ...fixture.operations,
    async prepareDocument(options) {
      const bin = path.join(options.destination, options.component, "bin");
      await mkdir(bin, { recursive: true });
      await writeFile(outside, "outside\n");
      await symlink(path.relative(bin, outside), path.join(bin, "tool"));
    },
  };
  try {
    await assert.rejects(() => stageDesktopComponent({
      platform: "darwin-arm64",
      component: "pandoc",
      output: fixture.output,
      cacheRoot: path.join(fixture.root, "cache"),
      inputDocument,
      operations,
    }), /symbolic link escapes the component root/u);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("interrupted stages are removed and never replace a prior output", async () => {
  const fixture = await stagingFixture("pandoc", { fail: true });
  await mkdir(fixture.output, { recursive: true });
  await writeFile(path.join(fixture.output, "sentinel"), "old\n");
  try {
    await assert.rejects(() => stageDesktopComponent({
      platform: "windows-x64",
      component: "pandoc",
      output: fixture.output,
      cacheRoot: path.join(fixture.root, "cache"),
      inputDocument: fixture.inputDocument,
      operations: fixture.operations,
    }), /synthetic staging interruption/u);
    assert.equal(await readFile(path.join(fixture.output, "sentinel"), "utf8"), "old\n");
    const entries = await import("node:fs/promises").then(({ readdir }) => readdir(fixture.root));
    assert.equal(entries.some((name) => name.startsWith(".output.incoming-")), false);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("document Runtime preparers expose component selection flags", async () => {
  const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
  const [windows, mac] = await Promise.all([
    readFile(path.join(repositoryRoot, "scripts/windows/prepare-document-runtime.ps1"), "utf8"),
    readFile(path.join(repositoryRoot, "scripts/macos/prepare-document-runtime.sh"), "utf8"),
  ]);
  assert.match(windows, /\[ValidateSet\("node", "pandoc"\)\]\[string\[\]\]\$Component/u);
  assert.doesNotMatch(windows, /officecli/i);
  assert.match(mac, /--component/u);
  assert.doesNotMatch(mac, /officecli/i);
});
