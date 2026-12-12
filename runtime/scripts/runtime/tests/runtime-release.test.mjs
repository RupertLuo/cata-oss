// Boundary: Runtime release packaging tests; verifies bundled public-skill policy without owning Skill behavior.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const compatibilityPath = join(repoRoot, "scripts/runtime/release-compatibility.json");
const builder = join(repoRoot, "scripts/runtime/build-runtime-release.sh");
const verifier = join(repoRoot, "scripts/runtime/verify-runtime-release.sh");
const compatibilityValidator = join(repoRoot, "scripts/runtime/validate-release-compatibility.mjs");
const gitBash = "C:/Program Files/Git/bin/bash.exe";

function runShellScript(script, args, options = {}) {
  if (process.platform === "win32") {
    assert.equal(existsSync(gitBash), true, `Git Bash is required at ${gitBash}`);
    return spawnSync(gitBash, [script, ...args], options);
  }
  return spawnSync(script, args, options);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

test("PPT Master is retired while PPT Pro remains packaged", () => {
  const retired = JSON.parse(readFileSync(join(repoRoot, "public-skills/.catalyst-retired-skills.json"), "utf8"));
  assert.ok(retired.includes("ppt-master"));
  assert.equal(existsSync(join(repoRoot, "public-skills/ppt-master")), false);
  assert.ok(existsSync(join(repoRoot, "skills/catalyst-ppt-pro/SKILL.md")));
  assert.ok(existsSync(join(repoRoot, "skills/catalyst-ppt-pro/scripts/render/catalyst_ppt_engine.py")));
});

function writeFixture(bundleFormat, privateProtocolVersion, exposeTaskShellCommands = true) {
  const root = mkdtempSync(join(tmpdir(), "catalyst-runtime-release-"));
  const codexRevision = "b".repeat(40);
  const schemaDigest = "a".repeat(64);
  const pythonLock = JSON.parse(readFileSync(
    join(repoRoot, "packaging/python/python-runtime.lock.json"),
    "utf8",
  ));
  const pythonPlatform = pythonLock.platforms["darwin-arm64"];
  const pythonRequirements = readFileSync(join(repoRoot, pythonPlatform.requirements), "utf8");
  const installedPythonLock = `${JSON.stringify({
    schemaVersion: 1,
    platform: "darwin-arm64",
    distribution: pythonLock.distribution,
    pythonVersion: pythonLock.pythonVersion,
    releaseTag: pythonLock.releaseTag,
    pypiIndexUrl: pythonLock.pypiIndexUrl,
    executable: pythonPlatform.executable,
    asset: {
      name: pythonPlatform.asset.name,
      length: pythonPlatform.asset.length,
      sha256: pythonPlatform.asset.sha256,
    },
    requirements: {
      name: "requirements.lock.txt",
      sha256: pythonPlatform.requirementsSha256,
    },
  }, null, 2)}\n`;
  const files = new Map([
    ["LICENSE-CODEX", "license\n"],
    ["bin/catalyst-app-server", "app-server\n"],
    ["provider-catalog.toml", "version = 1\n"],
    ["protocol/manifest.json", `${JSON.stringify({ codexRevision, schemaDigest, privateProtocolVersion })}\n`],
    ["runtime/runtime-manifest.json", "{}\n"],
    ["runtime/node/bin/node", "node\n"],
    ["runtime/node/lib/node_modules/npm/bin/npm-cli.js", "npm\n"],
    ["runtime/node/lib/node_modules/npm/bin/npx-cli.js", "npx\n"],
    ["runtime/node/lib/node_modules/corepack/dist/corepack.js", "corepack\n"],
    ["runtime/pandoc/pandoc", "pandoc\n"],
    ["runtime/python/bin/python3", "#!/bin/sh\nexit 0\n"],
    ["runtime/python/runtime.lock.json", installedPythonLock],
    ["runtime/python/requirements.lock.txt", pythonRequirements],
  ]);
  if (exposeTaskShellCommands) {
    files.set("codex-package.json", "{}\n");
    files.set("codex-path/node", "#!/bin/sh\n");
    files.set("codex-path/npm", "#!/bin/sh\n");
    files.set("codex-path/npx", "#!/bin/sh\n");
    files.set("codex-path/corepack", "#!/bin/sh\n");
    files.set(
      "codex-path/python",
      '#!/bin/sh\nexec "$(dirname -- "$0")/../runtime/python/bin/python3" "$@"\n',
    );
  }
  for (const [relative, contents] of files) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
    if (relative === "runtime/python/bin/python3") chmodSync(path, 0o755);
  }
  const manifest = {
    schemaVersion: 1,
    runtimeVersion: "0.1.0-test.1",
    platform: "darwin-arm64",
    createdAt: "2026-07-12T00:00:00Z",
    sourceCommit: "c".repeat(40),
    codexRevision,
    privateSkillBundleFormat: bundleFormat,
    privateProtocolVersion,
    protocolSchemaDigest: schemaDigest,
    files: [...files].map(([path, contents]) => ({
      path,
      length: Buffer.byteLength(contents),
      sha256: sha256(contents),
    })),
  };
  writeFileSync(join(root, "runtime-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(root, "runtime-manifest.sig"), '{"keyId":"unsigned-internal","signature":null}\n');
  return root;
}

function writeBundledFixture({ includeExternalComponent = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "catalyst-bundled-runtime-"));
  const codexRevision = "b".repeat(40);
  const schemaDigest = "a".repeat(64);
  const protocol = {
    codexRevision,
    catalystPackageVersion: "0.1.0",
    privateProtocolVersion: 43,
    schemaDigest,
  };
  const files = new Map([
    ["LICENSE-CODEX", "license\n"],
    ["bin/catalyst-app-server", "app-server\n"],
    ["provider-catalog.toml", "version = 1\n"],
    ["codex-package.json", "{}\n"],
    ["protocol/manifest.json", `${JSON.stringify(protocol)}\n`],
    ["public-skills/example/SKILL.md", "# Example\n"],
  ]);
  if (includeExternalComponent) {
    files.set("runtime/python/bin/python3", "python\n");
  }
  for (const [relative, contents] of files) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  const manifest = {
    schemaVersion: 1,
    artifactClass: "desktop-bundled-runtime",
    platform: "darwin-arm64",
    sourceCommit: "c".repeat(40),
    codexRevision,
    catalystPackageVersion: "0.1.0",
    privateProtocolVersion: 43,
    protocolSchemaDigest: schemaDigest,
    files: [...files]
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([path, contents]) => ({
        path,
        length: Buffer.byteLength(contents),
        sha256: sha256(contents),
      })),
  };
  writeFileSync(
    join(root, "bundled-runtime-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return root;
}

function verifyFixture(bundleFormat, privateProtocolVersion, exposeTaskShellCommands = true) {
  const root = writeFixture(bundleFormat, privateProtocolVersion, exposeTaskShellCommands);
  try {
    return runShellScript(
      verifier,
      ["--root", root, "--platform", "darwin-arm64", "--allow-unsigned-internal"],
      { encoding: "utf8" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function validateCompatibility(script, contractJson) {
  const temp = mkdtempSync(join(tmpdir(), "catalyst compatibility fixture "));
  const contract = join(temp, "copied contract with spaces.json");
  const output = join(temp, "release output");
  const releaseRoot = join(temp, "unread release root");
  writeFileSync(contract, contractJson);
  const args = script === builder
    ? [
        "--platform", "darwin-arm64",
        "--version", "0.1.0-test.1",
        "--output", output,
        "--validate-compatibility-only",
      ]
    : ["--root", releaseRoot, "--validate-compatibility-only"];
  const result = runShellScript(script, args, {
    encoding: "utf8",
    env: { ...process.env, CATALYST_RELEASE_COMPATIBILITY_PATH: contract },
  });
  const createdOutput = existsSync(output) || existsSync(releaseRoot);
  rmSync(temp, { recursive: true, force: true });
  return { ...result, createdOutput };
}

function runCompatibilityValidator(contractJson, validator = compatibilityValidator) {
  const temp = mkdtempSync(join(tmpdir(), "catalyst compatibility validator "));
  const contract = join(temp, "secret contract path.json");
  writeFileSync(contract, contractJson);
  const result = spawnSync(process.execPath, [validator, contract], { encoding: "utf8" });
  rmSync(temp, { recursive: true, force: true });
  return result;
}

test("shared release compatibility requires Runtime 43 and Skill 40-43", () => {
  const compatibility = JSON.parse(readFileSync(compatibilityPath, "utf8"));
  assert.deepEqual(compatibility, {
    privateSkillBundleFormat: 5,
    runtimePrivateProtocolVersion: 43,
    minimumSkillPrivateProtocolVersion: 40,
    maximumSkillPrivateProtocolVersion: 43,
  });
});

test("POSIX Runtime entry points accept an exact copied compatibility contract without staging", () => {
  const contract = '{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":40,"maximumSkillPrivateProtocolVersion":43}\n';
  for (const script of [builder, verifier]) {
    const result = validateCompatibility(script, contract);
    assert.equal(result.status, 0, `${script}: ${result.stderr}`);
    assert.equal(result.createdOutput, false, `${script} created output during compatibility validation`);
  }
});

const invalidCompatibilityContracts = new Map([
  ["old protocol property", ['{"privateSkillBundleFormat":5,"privateProtocolVersion":41}\n', "RELEASE_COMPATIBILITY_INVALID_OBJECT"]],
  ["string bundle format", ['{"privateSkillBundleFormat":"5","runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":40,"maximumSkillPrivateProtocolVersion":43}\n', "RELEASE_COMPATIBILITY_FIELD_MISMATCH_PRIVATE_SKILL_BUNDLE_FORMAT"]],
  ["bundle format 4", ['{"privateSkillBundleFormat":4,"runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":40,"maximumSkillPrivateProtocolVersion":43}\n', "RELEASE_COMPATIBILITY_FIELD_MISMATCH_PRIVATE_SKILL_BUNDLE_FORMAT"]],
  ["floating Runtime protocol", ['{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43.0,"minimumSkillPrivateProtocolVersion":40,"maximumSkillPrivateProtocolVersion":43}\n', "RELEASE_COMPATIBILITY_FIELD_MISMATCH_RUNTIME_PRIVATE_PROTOCOL_VERSION"]],
  ["string Skill minimum", ['{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":"40","maximumSkillPrivateProtocolVersion":43}\n', "RELEASE_COMPATIBILITY_FIELD_MISMATCH_MINIMUM_SKILL_PRIVATE_PROTOCOL_VERSION"]],
  ["Skill range 39-43", ['{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":39,"maximumSkillPrivateProtocolVersion":43}\n', "RELEASE_COMPATIBILITY_FIELD_MISMATCH_MINIMUM_SKILL_PRIVATE_PROTOCOL_VERSION"]],
  ["Skill range 40-44", ['{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":40,"maximumSkillPrivateProtocolVersion":44}\n', "RELEASE_COMPATIBILITY_FIELD_MISMATCH_MAXIMUM_SKILL_PRIVATE_PROTOCOL_VERSION"]],
  ["reversed Skill range", ['{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":43,"maximumSkillPrivateProtocolVersion":42}\n', "RELEASE_COMPATIBILITY_FIELD_MISMATCH_MINIMUM_SKILL_PRIVATE_PROTOCOL_VERSION"]],
  ["narrow Skill range", ['{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":43,"maximumSkillPrivateProtocolVersion":43}\n', "RELEASE_COMPATIBILITY_FIELD_MISMATCH_MINIMUM_SKILL_PRIVATE_PROTOCOL_VERSION"]],
  ["missing Skill maximum", ['{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":40}\n', "RELEASE_COMPATIBILITY_INVALID_OBJECT"]],
  ["malformed JSON", ['{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43,"secret":"DO_NOT_ECHO_FULL_FIXTURE"', "RELEASE_COMPATIBILITY_READ_PARSE_FAILURE"]],
  ["extra key", ['{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":40,"maximumSkillPrivateProtocolVersion":43,"secret":"DO_NOT_ECHO_FULL_FIXTURE"}\n', "RELEASE_COMPATIBILITY_INVALID_OBJECT"]],
  ["duplicate Runtime protocol", ['{"privateSkillBundleFormat":5,"runtimePrivateProtocolVersion":43,"runtimePrivateProtocolVersion":43,"minimumSkillPrivateProtocolVersion":40,"maximumSkillPrivateProtocolVersion":43}\n', "RELEASE_COMPATIBILITY_FIELD_MISMATCH_RUNTIME_PRIVATE_PROTOCOL_VERSION"]],
]);

for (const [name, [contract, reason]] of invalidCompatibilityContracts) {
  test(`POSIX Runtime entry points reject ${name} before staging`, () => {
    for (const script of [builder, verifier]) {
      const result = validateCompatibility(script, contract);
      assert.notEqual(result.status, 0, `${script} accepted ${name}`);
      assert.equal(result.status, 1);
      if (name === "malformed JSON") {
        assert.match(result.stderr, new RegExp(`^${reason}: .*copied contract with spaces\\.json: invalid JSON`, "u"));
        assert.match(result.stderr, /invalid release compatibility contract\n$/u);
      } else {
        assert.equal(result.stderr, `${reason}\ninvalid release compatibility contract\n`);
      }
      assert.doesNotMatch(result.stderr, /DO_NOT_ECHO_FULL_FIXTURE/u);
      assert.equal(result.createdOutput, false, `${script} created output for ${name}`);
    }
  });
}

test("compatibility validator reports a missing source constant without source content", () => {
  const temp = mkdtempSync(join(tmpdir(), "catalyst compatibility source "));
  try {
    const validator = join(temp, "scripts/runtime/validate-release-compatibility.mjs");
    mkdirSync(dirname(validator), { recursive: true });
    mkdirSync(join(temp, "crates/catalyst-private-skills/src"), { recursive: true });
    mkdirSync(join(temp, "crates/catalyst-app-server-protocol/src"), { recursive: true });
    writeFileSync(validator, readFileSync(compatibilityValidator, "utf8"));
    writeFileSync(
      join(temp, "crates/catalyst-private-skills/src/bundle_format.rs"),
      "SECRET_SOURCE_CONTENT_WITHOUT_THE_CONSTANT\n",
    );
    writeFileSync(
      join(temp, "crates/catalyst-app-server-protocol/src/types.rs"),
      "pub const PRIVATE_PROTOCOL_VERSION: u32 = 41;\n",
    );
    const result = runCompatibilityValidator("{}\n", validator);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "RELEASE_COMPATIBILITY_SOURCE_CONSTANT_MISSING\n");
    assert.doesNotMatch(result.stderr, /SECRET_SOURCE_CONTENT_WITHOUT_THE_CONSTANT|bundle_format\.rs/u);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("compatibility validator reports contract read failures with paths", () => {
  const missingPath = join(tmpdir(), "SECRET_MISSING_COMPATIBILITY_CONTRACT.json");
  const result = spawnSync(process.execPath, [compatibilityValidator, missingPath], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^RELEASE_COMPATIBILITY_READ_PARSE_FAILURE: .*SECRET_MISSING_COMPATIBILITY_CONTRACT\.json:/u);
});

test("shell Runtime verifier accepts bundle format 5 and private protocol 43", () => {
  const result = verifyFixture(5, 43);
  assert.equal(result.status, 0, result.stderr);
});

test("POSIX bundled Runtime dry-run exposes only the macOS bundled allowlist", () => {
  const temp = mkdtempSync(join(tmpdir(), "catalyst bundled dry run "));
  try {
    const result = runShellScript(builder, [
      "--platform", "darwin-arm64",
      "--version", "0.1.0-test.1",
      "--output", join(temp, "output"),
      "--bundled-only",
      "--dry-run",
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    for (const expected of [
      "bin/catalyst-app-server",
      "LICENSE-CODEX",
      "provider-catalog.toml",
      "codex-package.json",
      "public-skills/**",
      "protocol/**",
      "bundled-runtime-manifest.json",
    ]) {
      assert.match(result.stdout, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
    }
    assert.doesNotMatch(
      result.stdout,
      /runtime\/(?:python|node|pandoc|powershell)|funasr\/|codex-command-runner|(?:^|\n)runtime-manifest\.(?:json|sig)(?:\n|$)/u,
    );
    assert.equal(existsSync(join(temp, "output")), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("POSIX desktop-bundled Runtime dry-run includes document runtimes under the bundled manifest", () => {
  const temp = mkdtempSync(join(tmpdir(), "catalyst desktop bundled dry run "));
  try {
    const result = runShellScript(builder, [
      "--platform", "darwin-arm64",
      "--version", "0.1.0-test.1",
      "--output", join(temp, "output"),
      "--desktop-bundled",
      "--dry-run",
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    for (const expected of [
      "bin/catalyst-app-server",
      "provider-catalog.toml",
      "runtime/node/bin/node",
      "runtime/pandoc/pandoc",
      "runtime/python/bin/python3",
      "bundled-runtime-manifest.json",
    ]) {
      assert.match(result.stdout, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
    }
    assert.doesNotMatch(result.stdout, /(?:^|\n)runtime-manifest\.(?:json|sig)(?:\n|$)/u);
    assert.equal(existsSync(join(temp, "output")), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("shell bundled Runtime verifier accepts the minimal allowlist", () => {
  const root = writeBundledFixture();
  try {
    const result = runShellScript(
      verifier,
      ["--root", root, "--platform", "darwin-arm64", "--bundled-only"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shell bundled Runtime verifier rejects external component roots", () => {
  const root = writeBundledFixture({ includeExternalComponent: true });
  try {
    const result = runShellScript(
      verifier,
      ["--root", root, "--platform", "darwin-arm64", "--bundled-only"],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /external Runtime component is forbidden/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shell desktop-bundled Runtime verifier accepts document runtime roots", () => {
  const root = writeBundledFixture({ includeExternalComponent: true });
  try {
    const result = runShellScript(
      verifier,
      ["--root", root, "--platform", "darwin-arm64", "--desktop-bundled"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shell Runtime verifier rejects a release that does not expose bundled commands to task shells", () => {
  const result = verifyFixture(5, 43, false);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /task-shell command launcher is missing/);
});

test("Runtime release scripts advertise all bundled task-shell launchers", () => {
  const builderBody = readFileSync(builder, "utf8");
  const verifierBody = readFileSync(verifier, "utf8");
  for (const command of ["node", "npm", "npx", "corepack", "python"]) {
    assert.match(builderBody, new RegExp(`codex-path/${command}`));
    assert.match(verifierBody, new RegExp(`codex-path/${command}`));
  }
  assert.doesNotMatch(builderBody, /codex-path\/officecli/u);
  assert.doesNotMatch(verifierBody, /codex-path\/officecli/u);
  for (const target of ["npm-cli.js", "npx-cli.js", "corepack.js"]) {
    assert.match(verifierBody, new RegExp(target.replace(".", "\\.")));
  }
});

test("macOS Runtime builder honors persistent compilation and download caches", () => {
  const builderBody = readFileSync(builder, "utf8");
  assert.match(builderBody, /CARGO_TARGET_DIR/u);
  assert.match(builderBody, /CATALYST_DOCUMENT_RUNTIME_CACHE_DIR/u);
  assert.match(builderBody, /cargo build[\s\S]*--target-dir "\$cargo_target_dir"/u);
  assert.match(
    builderBody,
    /prepare-document-runtime\.sh[\s\S]*--cache-dir "\$runtime_cache_dir\/document"/u,
  );
  assert.match(
    builderBody,
    /prepare-python-runtime\.sh[\s\S]*--cache-dir "\$runtime_cache_dir\/python"/u,
  );
  assert.match(builderBody, /app_server="\$cargo_target_dir\/release\/catalyst-app-server"/u);
});

test("POSIX Runtime builder sorts manifest records by their complete portable path", () => {
  const builderBody = readFileSync(builder, "utf8");
  assert.match(
    builderBody,
    /const files = paths\.map\([\s\S]*?\)\s*\.sort\(\(left, right\) => left\.path < right\.path \? -1 : left\.path > right\.path \? 1 : 0\);/u,
  );
});

for (const bundleFormat of [4, 6]) {
  test(`shell Runtime verifier rejects bundle format ${bundleFormat}`, () => {
    const result = verifyFixture(bundleFormat, 43);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /unsupported Runtime manifest/);
  });
}

for (const privateProtocolVersion of [40, 42, 44]) {
  test(`shell Runtime verifier rejects private protocol ${privateProtocolVersion}`, () => {
    const result = verifyFixture(5, privateProtocolVersion);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /unsupported Runtime manifest/);
  });
}

test("PowerShell and shell Runtime scripts load the shared compatibility contract", () => {
  for (const relative of [
    "scripts/runtime/build-runtime-release.ps1",
    "scripts/runtime/build-runtime-release.sh",
    "scripts/runtime/verify-runtime-release.ps1",
    "scripts/runtime/verify-runtime-release.sh",
  ]) {
    assert.match(readFileSync(join(repoRoot, relative), "utf8"), /release-compatibility\.json/);
  }
});

test("POSIX Runtime scripts source one quoted compatibility loader without eval", () => {
  const helper = readFileSync(join(repoRoot, "scripts/runtime/release-compatibility.sh"), "utf8");
  assert.doesNotMatch(helper, /\beval\b/);
  for (const script of [builder, verifier]) {
    const body = readFileSync(script, "utf8");
    assert.match(body, /\. "\$script_dir\/release-compatibility\.sh"/);
  }
});
