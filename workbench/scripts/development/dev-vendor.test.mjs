import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  developmentVendorIsReusable as checkDevelopmentVendorIsReusable,
  prepareDevelopmentVendor,
} from "./dev-vendor.mjs";
import { ELECTRON_VENDOR_FULL_SCHEMA_VERSION } from "../packaging/electron/electron-vendor-state.mjs";
import { funAsrContentId } from "../funasr-release.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const DESKTOP_RUNTIME_LOCK = "desktop-runtime-lock\n";
const DESKTOP_RUNTIME_CONTENT_ID = sha256(DESKTOP_RUNTIME_LOCK);

test("reusing source vendor updates Runtime identity when executable bytes change", async (t) => {
  const workbenchRoot = await mkdtemp(path.join(os.tmpdir(), "source-vendor-identity-"));
  t.after(() => rm(workbenchRoot, { recursive: true, force: true }));
  const codexDir = path.join(workbenchRoot, "codex");
  const vendorRoot = path.join(workbenchRoot, "apps/desktop/vendor/catalyst/development/darwin-arm64");
  await mkdir(path.join(workbenchRoot, "runtime"), { recursive: true });
  const funasrBytes = await readFile(new URL("../../runtime/funasr-release.lock.json", import.meta.url));
  await writeFile(path.join(workbenchRoot, "runtime/funasr-release.lock.json"), funasrBytes);
  await writeFile(path.join(workbenchRoot, "runtime/desktop-runtime.lock.json"), DESKTOP_RUNTIME_LOCK);
  await mkdir(path.join(codexDir, "packaging/python"), { recursive: true });
  await writeFile(path.join(codexDir, "packaging/python/python-runtime.lock.json"), "{}");
  const funasrIdentity = funAsrContentId(JSON.parse(funasrBytes), "darwin-arm64");
  await writeFunAsrPayload(vendorRoot, "darwin-arm64", funasrIdentity);
  await writeFile(path.join(vendorRoot, "desktop-runtime.lock.json"), DESKTOP_RUNTIME_LOCK);
  await writeFile(path.join(vendorRoot, "dev-vendor.json"), JSON.stringify({
    funasrContentId: funasrIdentity, desktopRuntimeContentId: DESKTOP_RUNTIME_CONTENT_ID,
    pythonContentId: sha256("{}"), powershellContentId: null, powershellProfileContentId: null,
  }));
  await mkdir(path.join(vendorRoot, "runtime/python/bin"), { recursive: true });
  for (const relative of ["bin/python3", "runtime.lock.json", "requirements.lock.txt"]) {
    await writeFile(path.join(vendorRoot, "runtime/python", relative), "fixture");
  }
  const appServerExe = path.join(codexDir, "app-server");
  const coreExe = path.join(codexDir, "core-service");
  await mkdir(path.join(vendorRoot, "bin"));
  for (const [source, name] of [[appServerExe, "catalyst-app-server"], [coreExe, "catalyst-core-service"]]) {
    await writeFile(source, name);
    await writeFile(path.join(vendorRoot, "bin", name), "old");
  }
  const prepare = () => prepareDevelopmentVendor({ workbenchRoot, codexDir, platform: "darwin-arm64", appServerExe, coreExe });
  const active = async () => JSON.parse(await readFile(path.join(vendorRoot, "active.json"), "utf8"));
  await prepare();
  const first = await active();
  assert.equal(first.coreContentId, sha256("catalyst-core-service"));
  await prepare();
  assert.equal((await active()).runtimeContentId, first.runtimeContentId);
  await writeFile(appServerExe, "new-runtime-schema");
  await prepare();
  assert.notEqual((await active()).runtimeContentId, first.runtimeContentId);
  assert.equal(await readFile(path.join(vendorRoot, "bin/catalyst-app-server"), "utf8"), "new-runtime-schema");

  await unlink(path.join(vendorRoot, "bin/catalyst-app-server"));
  await prepare();
  assert.equal(
    await readFile(path.join(vendorRoot, "bin/catalyst-app-server"), "utf8"),
    "new-runtime-schema",
  );
});

test("offline source preparation rejects an incomplete vendor before fetching assets", async (t) => {
  const workbenchRoot = await mkdtemp(path.join(os.tmpdir(), "offline-dev-vendor-"));
  t.after(() => rm(workbenchRoot, { recursive: true, force: true }));
  const previous = process.env.CATALYST_DEV_OFFLINE;
  process.env.CATALYST_DEV_OFFLINE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.CATALYST_DEV_OFFLINE;
    else process.env.CATALYST_DEV_OFFLINE = previous;
  });
  await mkdir(path.join(workbenchRoot, "runtime"));
  for (const name of ["funasr-release.lock.json", "desktop-runtime.lock.json"]) {
    await writeFile(path.join(workbenchRoot, "runtime", name),
      await readFile(new URL(`../../runtime/${name}`, import.meta.url)));
  }
  const codexDir = path.join(workbenchRoot, "source-runtime");
  await mkdir(path.join(codexDir, "packaging", "python"), { recursive: true });
  await writeFile(path.join(codexDir, "packaging", "python", "python-runtime.lock.json"), "{}");
  await assert.rejects(prepareDevelopmentVendor({
    workbenchRoot, codexDir, platform: "darwin-arm64",
    appServerExe: "unused", coreExe: "unused",
  }), /Offline source development requires a complete reusable development vendor/);
});

function developmentVendorIsReusable(options) {
  return checkDevelopmentVendorIsReusable({
    desktopRuntimeIdentity: DESKTOP_RUNTIME_CONTENT_ID,
    ...options,
  });
}

test("development vendor does not stage a standalone Node runtime", async () => {
  const source = await readFile(new URL("./dev-vendor.mjs", import.meta.url), "utf8");

  assert.doesNotMatch(source, /prepareDocumentRuntime|packaging[\\/]document-runtime|officecli/u);
  assert.match(source, /removePackagedNodeRuntime\(vendorRoot\)/u);
});

async function writeFunAsrPayload(vendorRoot, platform, contentId) {
  const windows = platform === "windows-x64";
  const active = {
    schemaVersion: ELECTRON_VENDOR_FULL_SCHEMA_VERSION,
    platform,
    funasrContentId: contentId,
    funasrBinary: windows ? "funasr/bin/catalyst-funasr.exe" : "funasr/funasr",
    funasrConfig: "funasr/config.json",
  };
  const files = windows
    ? [
      active.funasrBinary,
      active.funasrConfig,
      "funasr/bin/nano/catalyst-funasr-nano-sidecar.exe",
      "funasr/bin/funasr.dll",
      "funasr/licenses/FunASR-LICENSE.txt",
    ]
    : [
      active.funasrBinary,
      active.funasrConfig,
      "funasr/funasr-nano-sidecar",
      "funasr/lib/libfunasr.dylib",
      "funasr/licenses/FunASR-LICENSE.txt",
    ];
  for (const relative of files) {
    const target = path.join(vendorRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "fixture");
  }
  await writeFile(path.join(vendorRoot, "active.json"), `${JSON.stringify(active)}\n`);
}

test("Windows development vendor requires matching Python and PowerShell runtimes", async (t) => {
  const vendorRoot = await mkdtemp(path.join(os.tmpdir(), "catalyst-dev-vendor-"));
  t.after(() => rm(vendorRoot, { recursive: true, force: true }));

  const lock = "pinned-powershell-lock";
  const powershellContentId = createHash("sha256").update(lock).digest("hex");
  const profile = "# Catalyst managed profile\n";
  const powershellProfileContentId = createHash("sha256").update(profile).digest("hex");
  const pythonContentId = "python-lock-id";
  await writeFunAsrPayload(vendorRoot, "windows-x64", "funasr-id");
  await writeFile(path.join(vendorRoot, "desktop-runtime.lock.json"), DESKTOP_RUNTIME_LOCK);
  await writeFile(path.join(vendorRoot, "dev-vendor.json"), JSON.stringify({
    funasrContentId: "funasr-id",
    desktopRuntimeContentId: DESKTOP_RUNTIME_CONTENT_ID,
    pythonContentId,
    powershellContentId,
    powershellProfileContentId,
  }));

  assert.equal(await developmentVendorIsReusable({
    vendorRoot,
    platform: "windows-x64",
    funasrIdentity: "funasr-id",
    pythonIdentity: pythonContentId,
    powershellIdentity: powershellContentId,
    powershellProfileIdentity: powershellProfileContentId,
  }), false);

  const powershellRoot = path.join(vendorRoot, "runtime", "powershell");
  await mkdir(path.join(powershellRoot, "7"), { recursive: true });
  await writeFile(path.join(powershellRoot, "runtime.lock.json"), lock);
  await writeFile(path.join(powershellRoot, "7", "pwsh.exe"), "pwsh");

  assert.equal(await developmentVendorIsReusable({
    vendorRoot,
    platform: "windows-x64",
    funasrIdentity: "funasr-id",
    pythonIdentity: pythonContentId,
    powershellIdentity: powershellContentId,
    powershellProfileIdentity: powershellProfileContentId,
  }), false);

  const pythonRoot = path.join(vendorRoot, "runtime", "python");
  await mkdir(pythonRoot, { recursive: true });
  await writeFile(path.join(pythonRoot, "python.exe"), "python");
  await writeFile(path.join(pythonRoot, "runtime.lock.json"), "{}\n");
  await writeFile(path.join(pythonRoot, "requirements.lock.txt"), "requirements\n");

  assert.equal(await developmentVendorIsReusable({
    vendorRoot,
    platform: "windows-x64",
    funasrIdentity: "funasr-id",
    pythonIdentity: pythonContentId,
    powershellIdentity: powershellContentId,
    powershellProfileIdentity: powershellProfileContentId,
  }), false);

  await writeFile(path.join(powershellRoot, "7", "Catalyst.Profile.ps1"), profile);

  assert.equal(await developmentVendorIsReusable({
    vendorRoot,
    platform: "windows-x64",
    funasrIdentity: "funasr-id",
    pythonIdentity: pythonContentId,
    powershellIdentity: powershellContentId,
    powershellProfileIdentity: powershellProfileContentId,
  }), true);

  await unlink(path.join(vendorRoot, "desktop-runtime.lock.json"));
  assert.equal(await developmentVendorIsReusable({
    vendorRoot,
    platform: "windows-x64",
    funasrIdentity: "funasr-id",
    pythonIdentity: pythonContentId,
    powershellIdentity: powershellContentId,
    powershellProfileIdentity: powershellProfileContentId,
  }), false);
  await writeFile(path.join(vendorRoot, "desktop-runtime.lock.json"), DESKTOP_RUNTIME_LOCK);

  const activePath = path.join(vendorRoot, "active.json");
  const active = JSON.parse(await readFile(activePath, "utf8"));
  await writeFile(activePath, `${JSON.stringify({ ...active, schemaVersion: 4 })}\n`);
  assert.equal(await developmentVendorIsReusable({
    vendorRoot,
    platform: "windows-x64",
    funasrIdentity: "funasr-id",
    pythonIdentity: pythonContentId,
    powershellIdentity: powershellContentId,
    powershellProfileIdentity: powershellProfileContentId,
  }), false);
  await writeFile(activePath, `${JSON.stringify(active)}\n`);

  await writeFile(path.join(powershellRoot, "7", "Catalyst.Profile.ps1"), "stale profile\n");
  assert.equal(await developmentVendorIsReusable({
    vendorRoot,
    platform: "windows-x64",
    funasrIdentity: "funasr-id",
    pythonIdentity: pythonContentId,
    powershellIdentity: powershellContentId,
    powershellProfileIdentity: powershellProfileContentId,
  }), false);
  await writeFile(path.join(powershellRoot, "7", "Catalyst.Profile.ps1"), profile);

  await unlink(path.join(vendorRoot, "funasr/bin/nano/catalyst-funasr-nano-sidecar.exe"));
  assert.equal(await developmentVendorIsReusable({
    vendorRoot,
    platform: "windows-x64",
    funasrIdentity: "funasr-id",
    pythonIdentity: pythonContentId,
    powershellIdentity: powershellContentId,
    powershellProfileIdentity: powershellProfileContentId,
  }), false);
});

test("macOS development vendor requires the managed Python runtime", async (t) => {
  const vendorRoot = await mkdtemp(path.join(os.tmpdir(), "catalyst-dev-vendor-macos-"));
  t.after(() => rm(vendorRoot, { recursive: true, force: true }));
  await writeFunAsrPayload(vendorRoot, "darwin-arm64", "funasr-id");
  await writeFile(path.join(vendorRoot, "desktop-runtime.lock.json"), DESKTOP_RUNTIME_LOCK);
  await writeFile(path.join(vendorRoot, "dev-vendor.json"), JSON.stringify({
    funasrContentId: "funasr-id",
    desktopRuntimeContentId: DESKTOP_RUNTIME_CONTENT_ID,
    pythonContentId: "python-lock-id",
    powershellContentId: null,
  }));

  const pythonRoot = path.join(vendorRoot, "runtime", "python");
  await mkdir(path.join(pythonRoot, "bin"), { recursive: true });
  await writeFile(path.join(pythonRoot, "bin", "python3"), "python");
  await writeFile(path.join(pythonRoot, "runtime.lock.json"), "{}\n");
  await writeFile(path.join(pythonRoot, "requirements.lock.txt"), "requirements\n");

  assert.equal(await developmentVendorIsReusable({
    vendorRoot,
    platform: "darwin-arm64",
    funasrIdentity: "funasr-id",
    pythonIdentity: "python-lock-id",
    powershellIdentity: null,
  }), true);
});

test("local FunASR is selected only when its canonical manifest exactly matches the lock", async () => {
  const module = await import("./dev-vendor.mjs");
  assert.equal(typeof module.localFunAsrManifestMatches, "function");
  if (typeof module.localFunAsrManifestMatches !== "function") return;

  const archive = {
    name: "funasr-runtime-windows-x64-0.1.0-rc.13.zip",
    bytes: 42,
    sha256: "b".repeat(64),
  };
  const canonical = {
    schema_version: 1,
    version: "0.1.0-rc.13",
    platform: "windows-x64",
    source_commit: "a".repeat(40),
    source_revision: "a".repeat(40),
    package_root: "catalyst-funasr",
    archive,
    files: [],
  };
  const bytes = Buffer.from(`${JSON.stringify(canonical)}\n`);
  const selected = {
    version: canonical.version,
    sourceCommit: canonical.source_commit,
    sourceRevision: canonical.source_revision,
    packageRoot: canonical.package_root,
    archive: {
      name: archive.name,
      length: archive.bytes,
      sha256: archive.sha256,
    },
    manifest: { length: bytes.length, sha256: sha256(bytes) },
  };
  assert.equal(module.localFunAsrManifestMatches(bytes, selected, "windows-x64"), true);
  assert.equal(module.localFunAsrManifestMatches(
    bytes,
    { ...selected, manifest: { ...selected.manifest, sha256: "c".repeat(64) } },
    "windows-x64",
  ), false);

  for (const stale of [
    { ...canonical, version: "0.1.0-rc.12" },
    { ...canonical, source_commit: "d".repeat(40) },
    { ...canonical, archive: { ...archive, sha256: "e".repeat(64) } },
  ]) {
    const staleBytes = Buffer.from(`${JSON.stringify(stale)}\n`);
    const selectedForBytes = {
      ...selected,
      manifest: { length: staleBytes.length, sha256: sha256(staleBytes) },
    };
    assert.equal(
      module.localFunAsrManifestMatches(staleBytes, selectedForBytes, "windows-x64"),
      false,
    );
  }
});
