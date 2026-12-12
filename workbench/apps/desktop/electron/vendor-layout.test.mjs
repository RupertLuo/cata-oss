import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { configureElectronDiagnosticWriter } from "./best-effort-diagnostics.mjs";
import { resolveElectronVendor } from "./vendor-layout.mjs";
import { resolveRunProfile } from "./run-profile.mjs";

const HASH = "a".repeat(64);
const PLATFORM = process.platform === "win32" ? "windows-x64" : "darwin-arm64";
const developmentProfile = resolveRunProfile("development", { isPackaged: false });
const packagedProfile = resolveRunProfile("adhoc", { isPackaged: true });

test("optional development Pandoc absence is quiet but invalid paths remain observable", async (t) => {
  const fixture = await createVendor(t);
  await writeFile(path.join(fixture.vendorRoot, "provider-catalog.toml"), "");
  const records = [];
  configureElectronDiagnosticWriter(null);
  configureElectronDiagnosticWriter((record) => records.push(record));
  t.after(() => configureElectronDiagnosticWriter(null));
  const request = () => resolveElectronVendor({
    runProfile: developmentProfile,
    resourcesPath: fixture.root,
    desktopRoot: fixture.desktopRoot,
  });
  assert.equal((await request()).pandocExecutable, null);
  assert.deepEqual(records, []);

  const executable = path.join(fixture.vendorRoot, "runtime", "pandoc",
    PLATFORM === "windows-x64" ? "pandoc.exe" : "pandoc");
  await mkdir(executable, { recursive: true });
  assert.equal((await request()).pandocExecutable, null);
  assert.deepEqual(records.map(({ operation, level }) => ({ operation, level })), [
    { operation: "vendor.pandoc.resolve", level: "warn" },
  ]);
});

test("packaged Pandoc remains required when the bundled executable is missing", async (t) => {
  const fixture = await createCompositeVendor(t, "darwin-arm64");
  await unlink(path.join(fixture.vendorRoot, "runtime/pandoc/pandoc"));
  await assert.rejects(resolveElectronVendor({
    runProfile: packagedProfile,
    resourcesPath: fixture.resourcesPath,
    desktopRoot: fixture.root,
    externalRuntimeResolution: fixture.resolution,
    platform: "darwin-arm64",
  }), { code: "ENOENT" });
});

test("resolves contained packaged FunASR paths from active.json", async (t) => {
  const fixture = await createVendor(t);
  const vendor = await resolveElectronVendor({
    runProfile: developmentProfile,
    resourcesPath: fixture.root,
    desktopRoot: fixture.desktopRoot,
  });
  assert.equal(vendor.funasrVersion, "0.1.0-rc.2");
  assert.equal(vendor.funasrContentId, "d".repeat(64));
  const canonicalRoot = await realpath(fixture.vendorRoot);
  assert.equal(vendor.funasrBinary, path.join(canonicalRoot, "funasr", "funasr"));
  assert.equal(vendor.funasrConfig, path.join(canonicalRoot, "funasr", "config.json"));
  assert.equal(
    vendor.pythonExecutable,
    path.join(
      canonicalRoot,
      "runtime",
      "python",
      ...(PLATFORM === "windows-x64" ? ["python.exe"] : ["bin", "python3"]),
    ),
  );
  assert.equal(
    vendor.powershellExecutable,
    PLATFORM === "windows-x64"
      ? path.join(canonicalRoot, "runtime", "powershell", "7", "pwsh.exe")
      : null,
  );
  assert.equal(
    vendor.powershellProfile,
    PLATFORM === "windows-x64"
      ? path.join(canonicalRoot, "runtime", "powershell", "7", "Catalyst.Profile.ps1")
      : null,
  );
  assert.equal(
    vendor.processSupervisorExecutable,
    PLATFORM === "windows-x64"
      ? await realpath(path.join(
        fixture.desktopRoot,
        "build",
        "windows-native",
        "Cata Process Supervisor.exe",
      ))
      : null,
  );
});

test("development vendor resolves the external FunASR target before it is downloaded", async (t) => {
  const fixture = await createVendor(t);
  const runtimeRoot = path.join(fixture.root, "isolated-runtime-components");
  const vendor = await resolveElectronVendor({
    runProfile: developmentProfile,
    resourcesPath: fixture.root,
    desktopRoot: fixture.desktopRoot,
    externalRuntimeRoot: runtimeRoot,
  });

  assert.equal(
    vendor.funasrModelsRoot,
    path.join(runtimeRoot, "components", "funasr", "e".repeat(64)),
  );
});

test("resolves the fixed Windows development process supervisor for a legacy vendor", async (t) => {
  const fixture = await createVendor(t, () => undefined, { platform: "windows-x64" });
  const vendor = await resolveElectronVendor({
    runProfile: developmentProfile,
    resourcesPath: fixture.root,
    desktopRoot: fixture.desktopRoot,
    platform: "windows-x64",
  });
  assert.equal(
    vendor.processSupervisorExecutable,
    await realpath(path.join(
      fixture.desktopRoot,
      "build",
      "windows-native",
      "Cata Process Supervisor.exe",
    )),
  );
});

test("legacy Windows development resolution fails closed without the process supervisor", async (t) => {
  const fixture = await createVendor(t, () => undefined, {
    platform: "windows-x64",
    includeSupervisor: false,
  });
  await assert.rejects(resolveElectronVendor({
    runProfile: developmentProfile,
    resourcesPath: fixture.root,
    desktopRoot: fixture.desktopRoot,
    platform: "windows-x64",
  }), /process supervisor executable is missing or invalid/u);
});

test("fails closed when the Windows private PowerShell executable is missing", async (t) => {
  if (PLATFORM !== "windows-x64") return;
  const fixture = await createVendor(t, () => undefined, { includePowerShell: false });
  await assert.rejects(
    resolveElectronVendor({
      runProfile: developmentProfile,
      resourcesPath: fixture.root,
      desktopRoot: fixture.desktopRoot,
    }),
    (error) => error.supportCode === "CAT-POWERSHELL-MISSING",
  );
});

test("fails closed when the Windows Cata PowerShell profile is missing", async (t) => {
  if (PLATFORM !== "windows-x64") return;
  const fixture = await createVendor(t, () => undefined, { includePowerShellProfile: false });
  await assert.rejects(
    resolveElectronVendor({
      runProfile: developmentProfile,
      resourcesPath: fixture.root,
      desktopRoot: fixture.desktopRoot,
    }),
    (error) => error.supportCode === "CAT-POWERSHELL-PROFILE-MISSING",
  );
});

test("fails closed when the Windows Cata PowerShell profile is not a file", async (t) => {
  if (PLATFORM !== "windows-x64") return;
  const fixture = await createVendor(t);
  const profile = path.join(
    fixture.vendorRoot,
    "runtime",
    "powershell",
    "7",
    "Catalyst.Profile.ps1",
  );
  await rm(profile);
  await mkdir(profile);
  await assert.rejects(
    resolveElectronVendor({
      runProfile: developmentProfile,
      resourcesPath: fixture.root,
      desktopRoot: fixture.desktopRoot,
    }),
    (error) => error.supportCode === "CAT-POWERSHELL-PROFILE-MISSING",
  );
});

test("fails closed when the managed Python executable is missing", async (t) => {
  const fixture = await createVendor(t, () => undefined, { includePython: false });
  await assert.rejects(
    resolveElectronVendor({
      runProfile: developmentProfile,
      resourcesPath: fixture.root,
      desktopRoot: fixture.desktopRoot,
    }),
    /python|ENOENT/i,
  );
});

test("classifies a damaged Windows PowerShell identity lock", async (t) => {
  if (PLATFORM !== "windows-x64") return;
  const fixture = await createVendor(t);
  await writeFile(
    path.join(fixture.vendorRoot, "runtime", "powershell", "runtime.lock.json"),
    '{"schemaVersion":1,"version":"5.1","executable":"powershell.exe"}\n',
  );
  await assert.rejects(
    resolveElectronVendor({
      runProfile: developmentProfile,
      resourcesPath: fixture.root,
      desktopRoot: fixture.desktopRoot,
    }),
    (error) => error.supportCode === "CAT-POWERSHELL-INTEGRITY",
  );
});

test("rejects malformed, escaping, absolute, and missing FunASR paths", async (t) => {
  for (const mutate of [
    (active) => { active.funasrContentId = "bad"; },
    (active) => { active.funasrBinary = "../escape"; },
    (active) => { active.funasrBinary = "/absolute/funasr"; },
    (active) => { active.funasrBinary = "funasr/missing"; },
  ]) {
    const fixture = await createVendor(t, mutate);
    await assert.rejects(resolveElectronVendor({
      runProfile: developmentProfile,
      resourcesPath: fixture.root,
      desktopRoot: fixture.desktopRoot,
    }), /FunASR|vendor field|vendor path|escaped|ENOENT/i);
  }
});

for (const platform of ["darwin-arm64", "windows-x64"]) {
  test(`resolves a packaged schema-v4 ${platform} composite vendor`, async (t) => {
    const fixture = await createCompositeVendor(t, platform);
    const vendor = await resolveElectronVendor({
      runProfile: packagedProfile,
      resourcesPath: fixture.resourcesPath,
      desktopRoot: fixture.root,
      externalRuntimeResolution: fixture.resolution,
      platform,
    });
    assert.equal(vendor.platform, platform);
    assert.equal(vendor.runtimeContentId, fixture.active.bundled.manifestDigest);
    assert.deepEqual(vendor.buildIdentity, {
      localBackendVersion: fixture.active.bundled.coreContentId,
      agentRuntimeVersion: fixture.active.bundled.codexRevision,
      protocolVersion: String(fixture.active.bundled.privateProtocolVersion),
    });
    assert.equal(vendor.localBackendExecutable, await realpath(path.join(fixture.vendorRoot, "bin/core")));
    assert.equal(vendor.agentRuntime, await realpath(path.join(fixture.vendorRoot, "bin/app-server")));
    assert.equal(
      vendor.pythonExecutable,
      await realpath(path.join(
        fixture.vendorRoot,
        "runtime/python",
        platform === "windows-x64" ? "python.exe" : "bin/python3",
      )),
    );
    assert.equal(
      vendor.pandocExecutable,
      await realpath(path.join(
        fixture.vendorRoot,
        "runtime/pandoc",
        platform === "windows-x64" ? "pandoc.exe" : "pandoc",
      )),
    );
    assert.equal(vendor.funasrModelsRoot, await realpath(fixture.componentRoots.funasr));
    assert.equal(
      vendor.funasrBinary,
      await realpath(path.join(
        fixture.vendorRoot,
        "funasr",
        platform === "windows-x64" ? "bin/catalyst-funasr.exe" : "funasr",
      )),
    );
    assert.equal(vendor.runtimeLeasePath, await realpath(fixture.resolution.leasePath));
    assert.equal(vendor.powershellExecutable === null, platform !== "windows-x64");
    assert.ok(vendor.funasrBinary);
    assert.equal(
      vendor.processSupervisorExecutable,
      platform === "windows-x64"
        ? await realpath(path.join(fixture.root, "Cata Process Supervisor.exe"))
        : null,
    );
  });

  test(`resolves bundled ${platform} executables before the model cache exists`, async (t) => {
    const fixture = await createCompositeVendor(t, platform);
    await rm(fixture.resolution.resolutionPath);
    await rm(fixture.componentRoots.funasr, { recursive: true });
    const vendor = await resolveElectronVendor({
      runProfile: packagedProfile,
      resourcesPath: fixture.resourcesPath,
      desktopRoot: fixture.root,
      externalRuntimeRoot: fixture.runtimeRoot,
      platform,
    });
    assert.equal(vendor.runtimeLeasePath, null);
    assert.equal(
      vendor.funasrModelsRoot,
      path.join(fixture.runtimeRoot, "components", "funasr", fixture.active.external.components.funasr),
    );
    assert.equal(vendor.agentRuntime, await realpath(path.join(fixture.vendorRoot, "bin/app-server")));
  });
}

test("packaged Windows composite resolution fails closed without the process supervisor", async (t) => {
  const fixture = await createCompositeVendor(t, "windows-x64", { includeSupervisor: false });
  await writeFile(
    path.join(fixture.resourcesPath, "Cata Process Supervisor.exe"),
    "wrong guessed location",
  );
  await assert.rejects(resolveElectronVendor({
    runProfile: packagedProfile,
    resourcesPath: fixture.resourcesPath,
    desktopRoot: fixture.root,
    externalRuntimeResolution: fixture.resolution,
    platform: "windows-x64",
  }), /process supervisor executable is missing or invalid/u);
});

test("packaged Windows composite resolution rejects a non-file process supervisor", async (t) => {
  const fixture = await createCompositeVendor(t, "windows-x64", { includeSupervisor: false });
  await mkdir(path.join(fixture.root, "Cata Process Supervisor.exe"));
  await assert.rejects(resolveElectronVendor({
    runProfile: packagedProfile,
    resourcesPath: fixture.resourcesPath,
    desktopRoot: fixture.root,
    externalRuntimeResolution: fixture.resolution,
    platform: "windows-x64",
  }), /process supervisor executable is missing or invalid/u);
});

test("packaged schema-v4 resolution fails closed on missing or mismatched component selection", async (t) => {
  const fixture = await createCompositeVendor(t, "darwin-arm64");
  const request = (resolution) => resolveElectronVendor({
    runProfile: packagedProfile,
    resourcesPath: fixture.resourcesPath,
    desktopRoot: fixture.root,
    externalRuntimeResolution: resolution,
    platform: "darwin-arm64",
  });
  await assert.rejects(request(null), /resolution is missing/u);
  await assert.rejects(
    request({ ...fixture.resolution, lockDigest: "9".repeat(64) }),
    /does not match/u,
  );
  await assert.rejects(
    request({ ...fixture.resolution, componentSetId: "8".repeat(64) }),
    /does not match/u,
  );
  await writeFile(fixture.resolution.resolutionPath, JSON.stringify({
    ...fixture.resolution,
    componentSetId: "7".repeat(64),
  }));
  await assert.rejects(request(fixture.resolution), /persisted resolution does not match/u);
});

test("packaged schema-v4 rejects escaped model roots and missing bundled executables", async (t) => {
  const fixture = await createCompositeVendor(t, "darwin-arm64");
  const outside = path.join(fixture.root, "outside-funasr-models");
  await mkdir(outside);
  const escapedResolution = {
    ...fixture.resolution,
    components: { funasr: outside },
  };
  await writeFile(fixture.resolution.resolutionPath, JSON.stringify(escapedResolution));
  await assert.rejects(resolveElectronVendor({
    runProfile: packagedProfile,
    resourcesPath: fixture.resourcesPath,
    desktopRoot: fixture.root,
    externalRuntimeResolution: escapedResolution,
    platform: "darwin-arm64",
  }), /escaped its content-addressed root/u);

  await writeFile(fixture.resolution.resolutionPath, JSON.stringify(fixture.resolution));
  await unlink(path.join(fixture.vendorRoot, "runtime/python/bin/python3"));
  await assert.rejects(resolveElectronVendor({
    runProfile: packagedProfile,
    resourcesPath: fixture.resourcesPath,
    desktopRoot: fixture.root,
    externalRuntimeResolution: fixture.resolution,
    platform: "darwin-arm64",
  }), /ENOENT|python|vendor/u);
});

test("packaged builds reject the legacy full-vendor schema", async (t) => {
  const fixture = await createVendor(t);
  const resourcesPath = path.join(fixture.root, "packaged-resources");
  await cp(fixture.vendorRoot, path.join(resourcesPath, "catalyst"), { recursive: true });
  await assert.rejects(resolveElectronVendor({
    runProfile: packagedProfile,
    resourcesPath,
    desktopRoot: fixture.desktopRoot,
    platform: PLATFORM,
  }), /active RunProfile/u);
});

async function createCompositeVendor(t, platform, { includeSupervisor = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "electron-composite-vendor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourcesPath = path.join(root, "resources");
  const vendorRoot = path.join(resourcesPath, "catalyst");
  if (platform === "windows-x64" && includeSupervisor) {
    await writeFile(path.join(root, "Cata Process Supervisor.exe"), "process supervisor");
  }
  for (const relative of [
    "bin/core",
    "bin/app-server",
    "provider-catalog.toml",
    platform === "windows-x64" ? "runtime/python/python.exe" : "runtime/python/bin/python3",
    platform === "windows-x64" ? "runtime/pandoc/pandoc.exe" : "runtime/pandoc/pandoc",
    platform === "windows-x64" ? "funasr/bin/catalyst-funasr.exe" : "funasr/funasr",
    "funasr/config.json",
    ...(platform === "windows-x64"
      ? ["runtime/powershell/7/pwsh.exe", "runtime/powershell/7/Catalyst.Profile.ps1"]
      : []),
    "public-skills/example/SKILL.md",
    "skills/private-skills.bundle",
  ]) {
    const target = path.join(vendorRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, relative);
  }
  if (platform === "windows-x64") {
    await writeFile(path.join(vendorRoot, "runtime/powershell/runtime.lock.json"), JSON.stringify({
      schemaVersion: 1,
      version: "7.6.4",
      asset: {
        name: "PowerShell-7.6.4-win-x64.zip",
        url: "https://github.com/PowerShell/PowerShell/releases/download/v7.6.4/PowerShell-7.6.4-win-x64.zip",
        length: 116979293,
        sha256: "80832551c52809301e6071c8bac977beb5a2f1ec953eb4db9f94deb953333793",
      },
      executable: "pwsh.exe",
      publisher: "Microsoft Corporation",
    }));
  }
  const names = ["funasr"];
  const contentIds = Object.fromEntries(names.map((name, index) => [name, String(index + 1).repeat(64)]));
  const active = {
    schemaVersion: 4,
    platform,
    bundled: {
      sourceCommit: "a".repeat(40),
      codexRevision: "b".repeat(40),
      catalystPackageVersion: "0.1.0",
      privateSkillBundleFormat: 5,
      privateProtocolVersion: 41,
      protocolSchemaDigest: "b".repeat(64),
      coreContentId: "c".repeat(64),
      skillContentId: "d".repeat(64),
      skillReleaseId: "skills-v48",
      manifestPath: "bundled-manifest.json",
      manifestDigest: "e".repeat(64),
      paths: {
        core: "bin/core",
        appServer: "bin/app-server",
        privateSkillsRelease: "skills",
      },
    },
    external: {
      lockRelativePath: "desktop-runtime.lock.json",
      lockDigest: "f".repeat(64),
      componentSetId: "9".repeat(64),
      components: contentIds,
    },
  };
  await writeFile(path.join(vendorRoot, "active.json"), JSON.stringify(active));
  const runtimeRoot = path.join(root, "runtime-components", platform);
  const componentRoots = {};
  const files = { funasr: ["model.onnx", "tokens.txt"] };
  for (const name of names) {
    const componentRoot = path.join(runtimeRoot, "components", name, contentIds[name]);
    componentRoots[name] = componentRoot;
    for (const relative of files[name]) {
      const target = path.join(componentRoot, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, relative);
    }
  }
  const leases = path.join(runtimeRoot, "leases");
  await mkdir(leases, { recursive: true });
  const leasePath = path.join(leases, "fixture.json");
  await writeFile(leasePath, "{}");
  const resolutionPath = path.join(runtimeRoot, "resolution.json");
  const resolution = {
    schemaVersion: 2,
    platform,
    lockDigest: active.external.lockDigest,
    componentSetId: active.external.componentSetId,
    components: componentRoots,
    resolutionPath,
    leasePath,
  };
  await writeFile(resolutionPath, JSON.stringify(resolution));
  return { root, resourcesPath, vendorRoot, active, runtimeRoot, resolution, componentRoots };
}

async function createVendor(
  t,
  mutate = () => undefined,
  {
    includePowerShell = true,
    includePowerShellProfile = true,
    includePython = true,
    includeSupervisor = true,
    platform = PLATFORM,
  } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "electron-vendor-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const desktopRoot = path.join(root, "desktop");
  const vendorRoot = path.join(
    desktopRoot,
    "vendor",
    "catalyst",
    "development",
    platform,
  );
  for (const relative of [
    "bin/catalyst-core-service",
    "bin/catalyst-app-server",
    "provider-catalog.toml",
    "funasr/funasr",
    "funasr/config.json",
    ...(includePython
      ? [platform === "windows-x64" ? "runtime/python/python.exe" : "runtime/python/bin/python3"]
      : []),
    ...(includePowerShell && platform === "windows-x64" ? ["runtime/powershell/7/pwsh.exe"] : []),
    ...(includePowerShellProfile && platform === "windows-x64"
      ? ["runtime/powershell/7/Catalyst.Profile.ps1"]
      : []),
  ]) {
    const target = path.join(vendorRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, relative);
  }
  if (platform === "windows-x64") {
    const lock = path.join(vendorRoot, "runtime", "powershell", "runtime.lock.json");
    await mkdir(path.dirname(lock), { recursive: true });
    await writeFile(lock, JSON.stringify({
      schemaVersion: 1,
      version: "7.6.4",
      asset: {
        name: "PowerShell-7.6.4-win-x64.zip",
        url: "https://github.com/PowerShell/PowerShell/releases/download/v7.6.4/PowerShell-7.6.4-win-x64.zip",
        length: 116979293,
        sha256: "80832551c52809301e6071c8bac977beb5a2f1ec953eb4db9f94deb953333793",
      },
      executable: "pwsh.exe",
      publisher: "Microsoft Corporation",
    }));
  }
  if (platform === "windows-x64" && includeSupervisor) {
    const supervisor = path.join(
      desktopRoot,
      "build",
      "windows-native",
      "Cata Process Supervisor.exe",
    );
    await mkdir(path.dirname(supervisor), { recursive: true });
    await writeFile(supervisor, "process supervisor");
  }
  await mkdir(path.join(vendorRoot, "skills"), { recursive: true });
  await writeFile(path.join(vendorRoot, "desktop-runtime.lock.json"), JSON.stringify({
    schemaVersion: 2,
    published: true,
    platforms: {
      [platform]: {
        components: [{
          name: "funasr",
          contentId: "e".repeat(64),
          url: `https://downloads.example.test/desktop-runtime/v1/${platform}/funasr.zip`,
          length: 1024,
          sha256: "f".repeat(64),
          manifestSha256: "e".repeat(64),
          fileCount: 1,
          unpackedLength: 2048,
        }],
      },
    },
  }));
  const active = {
    schemaVersion: 2,
    platform,
    runtimeContentId: HASH,
    skillContentId: "b".repeat(64),
    coreContentId: "c".repeat(64),
    funasrContentId: "d".repeat(64),
    funasrVersion: "0.1.0-rc.2",
    core: "bin/catalyst-core-service",
    appServer: "bin/catalyst-app-server",
    privateSkillsRelease: "skills",
    funasrBinary: "funasr/funasr",
    funasrConfig: "funasr/config.json",
  };
  mutate(active);
  await writeFile(path.join(vendorRoot, "active.json"), `${JSON.stringify(active)}\n`);
  return { root, desktopRoot, vendorRoot };
}
