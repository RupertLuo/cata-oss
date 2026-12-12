import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createDesktopRuntimeComponentInputs } from "./create-desktop-runtime-component-inputs.mjs";

test("component input v2 uses stable tool roles and ignores checkout paths and line endings", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-runtime-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lf = await writeFixture(path.join(root, "lf"), "\n");
  const crlf = await writeFixture(path.join(root, "crlf"), "\r\n");

  const lfDesired = await createDesktopRuntimeComponentInputs(lf);
  const crlfDesired = await createDesktopRuntimeComponentInputs(crlf);

  assert.equal(lfDesired.components[0].fingerprint, crlfDesired.components[0].fingerprint);
  assert.deepEqual(lfDesired.components.map(({ name }) => name), ["funasr"]);
  const input = JSON.parse(await readFile(path.join(lf.output, "funasr.json"), "utf8"));
  assert.equal(input.schemaVersion, 2);
  assert.deepEqual(input.signingPolicy, { executableContent: false, scheme: "none" });
  assert.equal(input.lockedSource.payload, "models-only");
  assert.deepEqual(Object.keys(input.toolManifest), [
    "identity", "materializer", "packager", "publisher", "stager", "verifier",
  ]);
  assert.deepEqual(Object.keys(input.toolManifest.stager), ["component-stager"]);
  assert.ok(Object.values(input.toolManifest).every((group) =>
    Object.values(group).every((digest) => /^[0-9a-f]{64}$/u.test(digest))));
});

async function writeFixture(root, eol) {
  const codexRoot = path.join(root, "codex");
  const workbenchRoot = path.join(root, "workbench");
  const output = path.join(root, "output");
  const files = {
    [path.join(codexRoot, "scripts/runtime/desktop-component-inputs.mjs")]: INPUT_MODULE,
    [path.join(codexRoot, "scripts/runtime/stage-desktop-component.mjs")]: "export const stage = true;\n",
    [path.join(codexRoot, "scripts/windows/prepare-document-runtime.ps1")]: "Write-Output 'prepare'\n",
    [path.join(codexRoot, "packaging/windows/document-runtime.lock.json")]: JSON.stringify({
      pandoc: { version: "3.10" },
    }),
    [path.join(codexRoot, "packaging/python/python-runtime.lock.json")]: JSON.stringify({}),
    [path.join(workbenchRoot, "runtime/funasr-release.lock.json")]: JSON.stringify({
      platforms: { "windows-x64": {
        releaseTag: "v0.1.0",
        version: "0.1.0",
        sourceCommit: "a".repeat(40),
        packageRoot: "catalyst-funasr",
        sourceRevision: "a".repeat(40),
        archive: { url: "https://example.com/archive", name: "archive.zip", length: 1, sha256: "b".repeat(64) },
        manifest: { url: "https://example.com/manifest", name: "manifest.json", length: 1, sha256: "c".repeat(64) },
        signature: { url: "https://example.com/signature", name: "signature.json", length: 1, sha256: "d".repeat(64) },
      } },
    }),
    [path.join(workbenchRoot, "package.json")]: JSON.stringify({ name: "fixture" }),
    [path.join(workbenchRoot, "pnpm-lock.yaml")]: "lockfileVersion: '9.0'\n",
    [path.join(workbenchRoot, ".github/workflows/desktop-runtime-components.yml")]: "name: fixture\n",
    [path.join(workbenchRoot, "scripts/funasr-release.mjs")]: "export const release = true;\n",
    [path.join(workbenchRoot, "scripts/release/package-desktop-runtime-component.mjs")]: "export const pack = true;\n",
  };
  for (const [filePath, content] of Object.entries(files)) {
    await mkdir(path.dirname(filePath), { recursive: true });
    const text = filePath.endsWith(".json") ? content : content.replaceAll("\n", eol);
    await writeFile(filePath, text, "utf8");
  }
  return { platform: "windows-x64", codexRoot, workbenchRoot, output };
}

const INPUT_MODULE = "export const legacyIdentityOwnerIsUnused = true;\n";
