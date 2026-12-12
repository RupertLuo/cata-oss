import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";

import * as verifier from "./verify-packaged-catalyst.mjs";
import {
  DESKTOP_RUNTIME_PUBLIC_BASE_URL,
  desktopRuntimeComponentSetId,
} from "./release/desktop-runtime-oss.mjs";

const { verifyIdenticalTrees } = verifier;
const SHA = "a".repeat(64);

test("accepts only a complete schema-v4 slim Catalyst package", async (t) => {
  const root = await slimFixture(t);
  await verifier.verifySlimCatalystPackage(root, { platform: "windows-x64" });
  const v3 = await slimFixture(t, 3);
  await verifier.verifySlimCatalystPackage(v3, { platform: "windows-x64" });
});

test("rejects obsolete, tampered, incomplete, or re-bundled external Runtime payloads", async (t) => {
  for (const mutate of [
    async (root) => {
      const active = JSON.parse(await readFile(path.join(root, "active.json"), "utf8"));
      active.schemaVersion = 2;
      await writeFile(path.join(root, "active.json"), JSON.stringify(active));
    },
    async (root) => writeFile(path.join(root, "bin", "catalyst-core-service.exe"), "tampered"),
    async (root) => rm(path.join(root, "bin", "catalyst-app-server.exe")),
    async (root) => {
      await mkdir(path.join(root, "funasr", "models"), { recursive: true });
      await writeFile(path.join(root, "funasr", "models", "model.bin"), "external");
    },
    async (root) => {
      const active = JSON.parse(await readFile(path.join(root, "active.json"), "utf8"));
      const manifestPath = path.join(root, active.bundled.manifestPath);
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      const target = path.join(root, "runtime", "node", "node.exe");
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "node");
      manifest.files.push({
        path: "runtime/node/node.exe",
        length: 4,
        sha256: createHash("sha256").update("node").digest("hex"),
        executable: false,
      });
      manifest.files.sort((left, right) => left.path.localeCompare(right.path));
      const bytes = Buffer.from(JSON.stringify(manifest));
      await writeFile(manifestPath, bytes);
      active.bundled.manifestDigest = createHash("sha256").update(bytes).digest("hex");
      await writeFile(path.join(root, "active.json"), JSON.stringify(active));
    },
    async (root) => {
      const lock = JSON.parse(await readFile(path.join(root, "desktop-runtime.lock.json"), "utf8"));
      lock.platforms["windows-x64"].manifestDigest = "b".repeat(64);
      await writeFile(path.join(root, "desktop-runtime.lock.json"), JSON.stringify(lock));
    },
  ]) {
    const root = await slimFixture(t);
    await mutate(root);
    await assert.rejects(
      verifier.verifySlimCatalystPackage(root, { platform: "windows-x64" }),
      /slim Catalyst package/iu,
    );
  }
});

test("rejects a macOS update ZIP at or above one GiB", async () => {
  const below = { size: 1024 * 1024 * 1024 - 1, isFile: () => true };
  const atLimit = { size: 1024 * 1024 * 1024, isFile: () => true };
  await verifier.verifyMacUpdateArchiveSize(["/tmp/Catalyst.zip"], async () => below);
  await assert.rejects(
    verifier.verifyMacUpdateArchiveSize(["/tmp/Catalyst.zip"], async () => atLimit),
    /below 1 GiB/u,
  );
});

async function slimFixture(t, lockSchemaVersion = 2) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-slim-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const platform = "windows-x64";
  const componentNames = ["funasr"];
  const components = Object.fromEntries(componentNames.map((name, index) => [
    name,
    String(index + 1).repeat(64),
  ]));
  const lockedComponents = componentNames.map((name, index) => {
    const contentId = components[name];
    const sha256 = String(index + 2).repeat(64);
    const archiveIdentity = lockSchemaVersion === 2 ? contentId : sha256;
    return {
      name,
      contentId,
      url: `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/desktop-runtime/v${lockSchemaVersion === 2 ? 1 : 3}/${platform}/${name}/${contentId}/${archiveIdentity}.zip`,
      length: 1,
      sha256,
      manifestSha256: contentId,
      fileCount: 1,
      unpackedLength: 1,
    };
  });
  const lock = {
    schemaVersion: lockSchemaVersion,
    published: true,
    signingKeyId: "fixture",
    signingPublicKeyPem: "public key",
    platforms: {
      [platform]: {
        componentSetId: desktopRuntimeComponentSetId({
          platform,
          components: lockedComponents,
          identityVersion: lockSchemaVersion === 2 ? 1 : 2,
        }),
        ...(lockSchemaVersion === 2 ? { manifestDigest: "c".repeat(64) } : {}),
        components: lockedComponents,
      },
    },
  };
  const payloads = {
    "bin/catalyst-core-service.exe": "core",
    "bin/catalyst-app-server.exe": "app-server",
    "skills/private-skills.bundle": "skills",
    "skills/private-skills-manifest.json": "{}",
    "protocol/schema.json": "{}",
    "configuration/default.json": "{}",
    "runtime/python/python.exe": "python",
    "runtime/pandoc/pandoc.exe": "pandoc",
    "runtime/powershell/7/pwsh.exe": "powershell",
    "funasr/bin/catalyst-funasr.exe": "funasr",
    "funasr/config.json": "{}",
    "desktop-runtime.lock.json": JSON.stringify(lock),
  };
  const files = [];
  for (const [relative, contents] of Object.entries(payloads)) {
    const target = path.join(root, ...relative.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
    const bytes = Buffer.from(contents);
    if (relative !== "desktop-runtime.lock.json") {
      files.push({
        path: relative,
        length: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        executable: false,
      });
    }
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  const manifest = {
    schemaVersion: 2,
    platform,
    sourceCommit: "1".repeat(40),
    codexRevision: "2".repeat(40),
    files,
    links: [],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  await writeFile(path.join(root, "bundled-manifest.json"), manifestBytes);
  await writeFile(path.join(root, "active.json"), JSON.stringify({
    schemaVersion: 4,
    platform,
    bundled: {
      sourceCommit: manifest.sourceCommit,
      codexRevision: manifest.codexRevision,
      catalystPackageVersion: "0.1.0",
      privateSkillBundleFormat: 5,
      privateProtocolVersion: 41,
      protocolSchemaDigest: "b".repeat(64),
      coreContentId: "d".repeat(64),
      skillContentId: "e".repeat(64),
      skillReleaseId: "skills-v48",
      manifestPath: "bundled-manifest.json",
      manifestDigest: createHash("sha256").update(manifestBytes).digest("hex"),
      paths: {
        core: "bin/catalyst-core-service.exe",
        appServer: "bin/catalyst-app-server.exe",
        privateSkillsRelease: "skills",
      },
    },
    external: {
      lockRelativePath: "desktop-runtime.lock.json",
      lockDigest: createHash("sha256").update(payloads["desktop-runtime.lock.json"]).digest("hex"),
      componentSetId: lock.platforms[platform].componentSetId,
      components,
    },
  }));
  return root;
}

test("accepts only a signed main app with the audio-input entitlement", async () => {
  await verifier.verifyMacAudioInputEntitlement("/tmp/Cata.app", async () => `
    <plist><dict>
      <key>com.apple.security.device.audio-input</key><true/>
    </dict></plist>
  `);
  await assert.rejects(
    verifier.verifyMacAudioInputEntitlement(
      "/tmp/Cata.app",
      async () => "<plist><dict/></plist>",
    ),
    /audio-input entitlement/u,
  );
  await assert.rejects(
    verifier.verifyMacAudioInputEntitlement(
      "/tmp/Cata.app",
      async () => "<key>com.apple.security.device.audio-input</key><false/>",
    ),
    /audio-input entitlement/u,
  );
});

test("rejects packaging when the renderer bundle is missing", async () => {
  assert.equal(typeof verifier.verifyRendererBundle, "function");
  const desktopRoot = await mkdtemp(path.join(os.tmpdir(), "catalyst-renderer-bundle-"));

  await assert.rejects(
    verifier.verifyRendererBundle(desktopRoot),
    /renderer bundle is missing: dist\/index\.html/u,
  );
});

test("rejects packaging when a referenced renderer asset is missing", async () => {
  const desktopRoot = await mkdtemp(path.join(os.tmpdir(), "catalyst-renderer-assets-"));
  await mkdir(path.join(desktopRoot, "dist"), { recursive: true });
  await writeFile(
    path.join(desktopRoot, "dist", "index.html"),
    '<script type="module" src="./assets/app.js"></script>',
  );

  await assert.rejects(
    verifier.verifyRendererBundle(desktopRoot),
    /renderer asset is missing: dist\/assets\/app\.js/u,
  );
});

test("accepts a complete renderer bundle from a relative desktop root", async () => {
  const desktopRoot = await mkdtemp(path.join(os.tmpdir(), "catalyst-renderer-relative-"));
  await mkdir(path.join(desktopRoot, "dist", "assets"), { recursive: true });
  await writeFile(
    path.join(desktopRoot, "dist", "index.html"),
    '<script type="module" src="./assets/app.js"></script>',
  );
  await writeFile(path.join(desktopRoot, "dist", "assets", "app.js"), "export {};\n");

  await verifier.verifyRendererBundle(path.relative(process.cwd(), desktopRoot));
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-package-verifier-"));
  const source = path.join(root, "source");
  const packaged = path.join(root, "packaged");
  for (const directory of [source, packaged]) {
    await mkdir(path.join(directory, "bin"), { recursive: true });
    await writeFile(path.join(directory, "bin", "node"), "runtime-bytes");
    await symlink("node", path.join(directory, "bin", "node-current"));
  }
  return { source, packaged };
}

test("accepts a packaged Catalyst tree whose bytes and links are unchanged", async () => {
  const { source, packaged } = await fixture();

  await verifyIdenticalTrees(source, packaged);
});

test("rejects a packaged Catalyst tree modified by signing", async () => {
  const { source, packaged } = await fixture();
  await writeFile(path.join(packaged, "bin", "node"), "re-signed-runtime-bytes");

  await assert.rejects(
    verifyIdenticalTrees(source, packaged),
    /packaged Catalyst resource differs: bin\/node/u,
  );
});

test("runs the Electron Node host and managed Python smoke tests", async () => {
  assert.equal(typeof verifier.verifyManagedRuntimeSmoke, "function");
  const { source: catalystRoot } = await fixture();
  const documentRuntime = path.join(catalystRoot, "runtime");
  await mkdir(path.join(catalystRoot, "bin"), { recursive: true });
  await mkdir(path.join(documentRuntime, "python", "bin"), { recursive: true });
  await writeFile(path.join(documentRuntime, "python", "bin", "python3"), "python");
  await writeFile(path.join(documentRuntime, "python", "runtime.lock.json"), JSON.stringify({
    pythonVersion: "3.12.13",
    executable: "bin/python3",
  }));
  await writeFile(path.join(catalystRoot, "active.json"), JSON.stringify({
    schemaVersion: 4,
    platform: "darwin-arm64",
    bundled: { paths: { appServer: "bin/catalyst-app-server" } },
  }));
  const calls = [];
  const run = async (executable, args, options) => {
    calls.push({ executable, args, options });
    if (args[0] === "-e") return "CATALYST_NODE_OK";
    if (args[0] === "-I") return JSON.stringify({ version: "3.12.13" });
    return "";
  };

  await verifier.verifyManagedRuntimeSmoke(catalystRoot, {
    desktopExecutable: "/Applications/Cata.app/Contents/MacOS/Cata",
    run,
  });

  assert.deepEqual(calls.map(({ args }) => args[0]), [
    "-e", "-I",
  ]);
  assert.equal(calls[0].executable, "/Applications/Cata.app/Contents/MacOS/Cata");
  assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, "1");
  const pythonCall = calls.find(({ args }) => args[0] === "-I");
  assert.ok(pythonCall.args.includes("-B"));
  for (const call of calls.slice(1)) {
    assert.equal(call.options.env.PYTHONDONTWRITEBYTECODE, "1");
    assert.equal(call.options.env.PYTHONNOUSERSITE, "1");
  }
});

test("runs the bundled Windows PowerShell version and command smoke", async (t) => {
  const catalystRoot = await mkdtemp(path.join(os.tmpdir(), "catalyst-powershell-smoke-"));
  t.after(() => rm(catalystRoot, { recursive: true, force: true }));
  const runtime = path.join(catalystRoot, "runtime");
  const executable = path.join(runtime, "powershell", "7", "pwsh.exe");
  await mkdir(path.dirname(executable), { recursive: true });
  await writeFile(executable, "pwsh");
  await writeFile(path.join(runtime, "powershell", "runtime.lock.json"), JSON.stringify({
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
  await writeFile(path.join(catalystRoot, "active.json"), JSON.stringify({
    schemaVersion: 4,
    platform: "windows-x64",
    bundled: { paths: { appServer: "bin/catalyst-app-server.exe" } },
  }));
  const calls = [];
  await verifier.verifyPowerShellRuntimeSmoke(catalystRoot, async (file, args) => {
    calls.push({ file, args });
    return args.includes("$PSVersionTable.PSVersion.ToString()") ? "7.6.4" : "CATALYST_PWSH_OK";
  });
  assert.equal(calls[0].file, executable);
  assert.deepEqual(calls.map(({ args }) => args.at(-1)), [
    "$PSVersionTable.PSVersion.ToString()",
    "[Console]::Out.Write('CATALYST_PWSH_OK')",
  ]);
});

test("runs both bounded non-inference FunASR smoke commands", async (t) => {
  assert.equal(typeof verifier.verifyFunAsrRuntimeSmoke, "function");
  const catalystRoot = await funasrFixture(t);
  const calls = [];
  await verifier.verifyFunAsrRuntimeSmoke(catalystRoot, async (executable, args, options) => {
    calls.push({ executable, args, options });
    return "FunASR help";
  });
  assert.deepEqual(calls.map(({ args }) => args), [
    ["--help"],
    ["finish-live", "--help"],
  ]);
  assert.match(calls[0].executable, /funasr$/u);
  for (const call of calls) {
    assert.equal(call.options.timeout, 60_000);
  }
});

test("accepts the isolated Windows FunASR bin and nano sidecar layout", async (t) => {
  const catalystRoot = await funasrFixture(t, () => undefined, "windows-x64");
  const calls = [];
  await verifier.verifyFunAsrRuntimeSmoke(catalystRoot, async (executable, args, options) => {
    calls.push({ executable, args, options });
    return "FunASR help";
  });
  assert.match(calls[0].executable, /bin[\\/]catalyst-funasr\.exe$/u);
  assert.deepEqual(calls.map(({ args }) => args), [
    ["--help"],
    ["finish-live", "--help"],
  ]);
});

test("rejects incomplete or failing packaged FunASR", async (t) => {
  for (const relative of [
    "funasr/funasr-nano-sidecar",
    "funasr/config.json",
    "funasr/lib/libfunasr.dylib",
    "funasr/licenses/FunASR-LICENSE.txt",
  ]) {
    const catalystRoot = await funasrFixture(t);
    await rm(path.join(catalystRoot, relative), { force: true });
    await assert.rejects(verifier.verifyFunAsrRuntimeSmoke(catalystRoot, async () => "help"), /FunASR/i);
  }
  const failingRoot = await funasrFixture(t);
  await assert.rejects(
    verifier.verifyFunAsrRuntimeSmoke(failingRoot, async () => { throw new Error("exit 1"); }),
    /FunASR/i,
  );
});

test("rejects the obsolete packaged vendor schema", async (t) => {
  const catalystRoot = await funasrFixture(t, (active) => { active.schemaVersion = 1; });
  await assert.rejects(
    verifier.verifyFunAsrRuntimeSmoke(catalystRoot, async () => "help"),
    /schema/i,
  );
});

async function funasrFixture(t, mutate = () => undefined, platform = "darwin-arm64") {
  const catalystRoot = await mkdtemp(path.join(os.tmpdir(), "catalyst-funasr-smoke-"));
  t.after(() => rm(catalystRoot, { recursive: true, force: true }));
  const files = platform === "windows-x64" ? {
    "funasr/bin/catalyst-funasr.exe": "executable",
    "funasr/bin/runtime.dll": "library",
    "funasr/bin/nano/catalyst-funasr-nano-sidecar.exe": "sidecar",
    "funasr/config.json": "{}\n",
    "funasr/licenses/FunASR-LICENSE.txt": "license",
  } : {
    "funasr/funasr": "executable",
    "funasr/funasr-nano-sidecar": "sidecar",
    "funasr/config.json": "{}\n",
    "funasr/lib/libfunasr.dylib": "library",
    "funasr/licenses/FunASR-LICENSE.txt": "license",
  };
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(catalystRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  if (platform !== "windows-x64") {
    await chmod(path.join(catalystRoot, "funasr/funasr"), 0o755);
    await chmod(path.join(catalystRoot, "funasr/funasr-nano-sidecar"), 0o755);
  }
  const active = {
    schemaVersion: 4,
    platform,
    bundled: {
      paths: {
        appServer: platform === "windows-x64"
          ? "bin/catalyst-app-server.exe"
          : "bin/catalyst-app-server",
      },
    },
  };
  mutate(active);
  await writeFile(path.join(catalystRoot, "active.json"), JSON.stringify(active));
  return catalystRoot;
}
