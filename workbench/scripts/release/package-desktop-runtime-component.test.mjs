import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { packageDesktopRuntimeComponent } from "./package-desktop-runtime-component.mjs";
import { prepareDataOnlyRuntimeComponentEvidence } from "./desktop-runtime-component-evidence.mjs";

const execFileAsync = promisify(execFile);
const PYTHON = process.env.CATALYST_PYTHON
  || (process.platform === "win32" ? "python" : "python3");
const PYTHON_TEST_OPTIONS = {
  skip: spawnSync(PYTHON, ["--version"], { stdio: "ignore", windowsHide: true }).status === 0
    ? false
    : `Python executable is unavailable: ${PYTHON}`,
};

test("packages only FunASR model data and verifies its input/source identities", PYTHON_TEST_OPTIONS, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-single-component-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const output = path.join(root, "output");
  await mkdir(path.join(source, "funasr/bin"), { recursive: true });
  await mkdir(path.join(source, "funasr/models"), { recursive: true });
  await writeFile(path.join(source, "funasr/bin/funasr-runtime.exe"), "engine");
  await writeFile(path.join(source, "funasr/config.json"), "{}\n");
  await writeFile(path.join(source, "funasr/models/model.bin"), "model");
  const input = {
    archivePolicy: fixtureArchivePolicy(),
    component: "funasr",
    lockedSource: fixtureLockedSource("darwin-arm64"),
    platform: "darwin-arm64",
    schemaVersion: 2,
    toolManifest: fixtureToolManifest(),
    signingPolicy: { executableContent: false, scheme: "none" },
    toolchain: { node: "24.14.0", python: "3.12.13", target: "darwin-arm64" },
  };
  await writeFile(path.join(source, "component-input.json"), `${JSON.stringify(input, null, 2)}\n`);
  const canonical = JSON.stringify(canonicalValue(input));
  const fingerprint = createHash("sha256")
    .update("catalyst-desktop-component-input-v2\0")
    .update(canonical)
    .digest("hex");
  const sourceIdentity = createHash("sha256")
    .update("catalyst-desktop-component-source-v2\0")
    .update(JSON.stringify(canonicalValue(input.lockedSource)))
    .digest("hex");
  const descriptor = await packageDesktopRuntimeComponent({
    platform: "darwin-arm64",
    component: "funasr",
    sourceRoot: source,
    output,
    inputFingerprint: fingerprint,
    sourceIdentity,
  });
  assert.equal(descriptor.components.length, 1);
  assert.equal(descriptor.components[0].name, "funasr");
  assert.equal(descriptor.components[0].sourcePrefix, "funasr/models");
  assert.equal(descriptor.components[0].inputFingerprint, fingerprint);
  assert.equal(descriptor.components[0].sourceIdentity, sourceIdentity);
  assert.equal(
    JSON.parse(await readFile(path.join(output, "desktop-runtime-components.json"), "utf8"))
      .components[0].contentId,
    descriptor.components[0].contentId,
  );
  const archive = path.join(output, descriptor.components[0].archive);
  const inspection = JSON.parse((await execFileAsync(PYTHON, [
    "-c",
    [
      "import json,sys,zipfile",
      "z=zipfile.ZipFile(sys.argv[1])",
      "m=json.loads(z.read('component-manifest.json'))",
      "print(json.dumps({'names':z.namelist(),'files':m['files']}))",
    ].join(";"),
    archive,
  ], { encoding: "utf8" })).stdout.trim());
  assert.deepEqual(inspection.names, ["component-manifest.json", "model.bin"]);
  assert.deepEqual(inspection.files.map(({ path: file, executable }) => ({ file, executable })), [
    { file: "model.bin", executable: false },
  ]);
  const evidence = await prepareDataOnlyRuntimeComponentEvidence({
    object: {
      ...descriptor.components[0],
      platform: "darwin-arm64",
      filePath: archive,
    },
    evidenceRoot: path.join(root, "evidence"),
  });
  assert.deepEqual(
    { kind: evidence.kind, verified: evidence.verified, fileCount: evidence.fileCount },
    { kind: "data-only", verified: true, fileCount: 1 },
  );
});

test("dereferences a safe relative model symlink into an ordinary ZIP member", PYTHON_TEST_OPTIONS, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-single-component-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const output = path.join(root, "output");
  const modelTarget = path.join(source, "funasr/models/model.bin");
  await mkdir(path.dirname(modelTarget), { recursive: true });
  await writeFile(modelTarget, "model");
  await symlink("model.bin", path.join(source, "funasr/models/model-link.bin"));
  const identity = await writeInput(source, "funasr");

  const descriptor = await packageDesktopRuntimeComponent({
    platform: "darwin-arm64",
    component: "funasr",
    sourceRoot: source,
    output,
    ...identity,
  });
  const archive = path.join(output, descriptor.components[0].archive);
  const inspection = JSON.parse((await execFileAsync(PYTHON, [
    "-c",
    [
      "import json,stat,sys,zipfile",
      "z=zipfile.ZipFile(sys.argv[1])",
      "i=z.getinfo('model-link.bin')",
      "print(json.dumps({'content':z.read('model-link.bin').decode(),'type':stat.S_IFMT(i.external_attr >> 16)}))",
    ].join(";"),
    archive,
  ], { encoding: "utf8" })).stdout.trim());
  assert.deepEqual(inspection, { content: "model", type: 0o100000 });
});

test("rejects a model symlink that escapes its verified tree", PYTHON_TEST_OPTIONS, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-single-component-escape-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const output = path.join(root, "output");
  await mkdir(path.join(source, "funasr/models"), { recursive: true });
  await writeFile(path.join(root, "outside"), "outside");
  await symlink("../../../outside", path.join(source, "funasr/models/escape.bin"));
  const identity = await writeInput(source, "funasr");

  await assert.rejects(() => packageDesktopRuntimeComponent({
    platform: "darwin-arm64",
    component: "funasr",
    sourceRoot: source,
    output,
    ...identity,
  }), /symlink|non-ordinary/u);
});

async function writeInput(source, component) {
  const input = {
    archivePolicy: fixtureArchivePolicy(),
    component,
    lockedSource: fixtureLockedSource("darwin-arm64"),
    platform: "darwin-arm64",
    schemaVersion: 2,
    toolManifest: fixtureToolManifest(),
    signingPolicy: { executableContent: false, scheme: "none" },
    toolchain: { node: "24.14.0", python: "3.12.13", target: "darwin-arm64" },
  };
  await writeFile(path.join(source, "component-input.json"), `${JSON.stringify(input, null, 2)}\n`);
  return {
    inputFingerprint: createHash("sha256")
      .update("catalyst-desktop-component-input-v2\0")
      .update(JSON.stringify(canonicalValue(input)))
      .digest("hex"),
    sourceIdentity: createHash("sha256")
      .update("catalyst-desktop-component-source-v2\0")
      .update(JSON.stringify(canonicalValue(input.lockedSource)))
      .digest("hex"),
  };
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]));
  }
  return value;
}

function fixtureToolManifest() {
  const roles = {
    identity: [
      "component-matrix", "component-planner", "identity-contract", "input-generator", "planner-cli",
    ],
    materializer: ["dependency-lock", "funasr-release-policy", "materialize-wrapper", "package-manifest"],
    packager: ["dependency-lock", "package-manifest", "package-wrapper", "zip-packager"],
    publisher: [
      "activation-policy", "dependency-lock", "fragment-finalizer", "oss-contract",
      "oss-implementation", "package-manifest", "publish-coordinator", "workflow-contract",
    ],
    stager: ["component-stager"],
    verifier: ["data-only-verifier", "evidence-wrapper"],
  };
  return Object.fromEntries(Object.entries(roles).map(([group, names], index) => [
    group,
    Object.fromEntries(names.map((name) => [name, String(index + 1).repeat(64)])),
  ]));
}

function fixtureLockedSource(platform) {
  const asset = (name, fill) => ({
    url: `https://example.com/${name}`,
    name,
    length: 1,
    sha256: fill.repeat(64),
  });
  return {
    releaseTag: "v0.1.0",
    version: "0.1.0",
    sourceCommit: "a".repeat(40),
    packageRoot: "funasr",
    sourceRevision: "a".repeat(40),
    archive: asset("archive.zip", "b"),
    manifest: asset("manifest.json", "c"),
    ...(platform === "windows-x64" ? { signature: asset("signature.json", "d") } : {}),
    payload: "models-only",
  };
}

function fixtureArchivePolicy() {
  return {
    compression: "deflate-6",
    format: "zip",
    memberOrder: "utf8-bytewise",
    timestamp: "2026-01-01T00:00:00Z",
  };
}
