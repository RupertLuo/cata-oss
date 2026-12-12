import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const scriptUrl = new URL("../../dev-with-source-skills.mjs", import.meta.url);
const layoutUrl = new URL("./repository-layout.mjs", import.meta.url);
const pythonCacheUrl = new URL("./python-cache.mjs", import.meta.url);
const runFile = promisify(execFile);

const corePptProVersion = (await readFile(new URL("../crates/core-service/src/ppt_pro.rs", scriptUrl), "utf8")).match(/pub const PPT_PRO_SKILL_VERSION:\s*&str\s*=\s*"([^"]+)"/u)?.[1];
assert.ok(corePptProVersion, "source fixture must follow the Core Skill pin");
async function writePptProManifest(codexDir, version = corePptProVersion) {
  const directory = path.join(codexDir, "skills", "catalyst-ppt-pro");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "catalyst-skill.toml"),
    `version = "${version}"\n`,
  );
}

test("quarantines generated Python bytecode before prewarming source Skills", async (context) => {
  const sourceRoot = await mkdtemp(
    path.join(tmpdir(), "catalyst-skill-python-cache-"),
  );
  const quarantineRoot = await mkdtemp(
    path.join(tmpdir(), "catalyst-skill-python-quarantine-"),
  );
  context.after(() => rm(sourceRoot, { recursive: true, force: true }));
  context.after(() => rm(quarantineRoot, { recursive: true, force: true }));

  const cacheDirectory = path.join(sourceRoot, "ppt", "scripts", "__pycache__");
  await mkdir(cacheDirectory, { recursive: true });
  await writeFile(
    path.join(cacheDirectory, "authoring.cpython-312.pyc"),
    "generated",
  );

  const { quarantinePythonBytecodeCaches } = await import(pythonCacheUrl);
  const result = quarantinePythonBytecodeCaches(sourceRoot, quarantineRoot);

  await assert.rejects(
    readFile(path.join(cacheDirectory, "authoring.cpython-312.pyc")),
  );
  assert.equal(result.count, 1);
  assert.ok(result.quarantineDirectory.startsWith(quarantineRoot));
  assert.equal(
    await readFile(
      path.join(
        result.quarantineDirectory,
        "ppt",
        "scripts",
        "__pycache__",
        "authoring.cpython-312.pyc",
      ),
      "utf8",
    ),
    "generated",
  );
});

test("finds a sibling checkout from both the main repository and a nested worktree", async () => {
  let layout = null;
  try {
    layout = await import(layoutUrl);
  } catch {
    // RED: the repository-layout helper does not exist yet.
  }
  assert.equal(typeof layout?.resolveSiblingCheckout, "function");
  const sourceRoot = path.join(tmpdir(), "catalyst-source");
  const workbenchRoot = path.join(sourceRoot, "catalyst-workbench-private");
  const checkout = path.join(sourceRoot, "catalyst-codex-private");
  const exists = (candidate) => candidate === checkout;

  assert.equal(
    layout.resolveSiblingCheckout(
      workbenchRoot,
      "catalyst-codex-private",
      exists,
    ),
    checkout,
  );
  assert.equal(
    layout.resolveSiblingCheckout(
      path.join(workbenchRoot, ".worktrees", "diagnostics"),
      "catalyst-codex-private",
      exists,
    ),
    checkout,
  );
});

test("creates the identity output directory before writing the generated identity", async () => {
  const source = await readFile(scriptUrl, "utf8");
  const createDirectory =
    "mkdirSync(path.dirname(identityPath), { recursive: true });";
  const writeIdentity = "writeFileSync(identityPath,";

  assert.match(
    source,
    new RegExp(createDirectory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "u"),
  );
  assert.ok(
    source.indexOf(createDirectory) < source.indexOf(writeIdentity),
    "the identity output directory must exist before writeFileSync runs",
  );
});

test("prepares the Windows native helper set before the source-skills vendor", async () => {
  const source = await readFile(scriptUrl, "utf8");
  const helpers =
    "await prepareElectronNativeHelpers({ platform: vendorPlatform });";
  const vendor = "await prepareDevelopmentVendor({";

  assert.match(
    source,
    /import \{ prepareElectronNativeHelpers \} from "\.\/packaging\/electron\/prepare-electron-native-helpers\.mjs"/u,
  );
  assert.ok(source.indexOf(helpers) > source.indexOf("if (!dryRun) {"));
  assert.ok(source.indexOf(helpers) < source.indexOf(vendor));
  assert.match(source, /appServerExe: codexRuntimeExecutable/u);
});

test("builds the XLSX sidecar before staging Cata Office editors", async () => {
  const source = await readFile(scriptUrl, "utf8");
  const sidecarBuild = '["build", "--release", "-p", "xlsx-sidecar", "--locked"]';
  const editorStaging = "await stageCataOfficeEditors({";

  assert.match(source, /resolveCataOfficeSidecarArtifact/u);
  assert.ok(source.indexOf(sidecarBuild) >= 0);
  assert.ok(
    source.indexOf(sidecarBuild) < source.indexOf(editorStaging),
    "the release sidecar must exist before editor staging reads it",
  );
});

test("source Core includes the development account authority feature", async () => {
  const source = await readFile(scriptUrl, "utf8");
  assert.match(source, /"core",\s*workbenchRoot,\s*\[\s*"build", "-p", "catalyst-core-service", "--bin", "catalyst-core-service",\s*"--features",\s*localBackendCargoFeatures\(\s*resolvePreparationRunProfile\(RUN_PROFILE_MODES.DEVELOPMENT\)/u);
});

test("uses one validated development port for Vite, wait-on, and Electron", async (context) => {
  const codexDir = await mkdtemp(path.join(tmpdir(), "catalyst-codex-port-"));
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);

  const scriptPath = fileURLToPath(scriptUrl);
  const { stdout } = await runFile(
    process.execPath,
    [scriptPath, "--dry-run"],
    {
      env: {
        ...process.env,
        CATALYST_CODEX_DIR: codexDir,
        CATALYST_DEV_PORT: "1421",
      },
    },
  );

  assert.match(stdout, /CATALYST_DEV_ORIGIN = http:\/\/127\.0\.0\.1:1421/u);
  const source = await readFile(scriptUrl, "utf8");
  assert.match(
    source,
    /vite --host 127\.0\.0\.1 --port \$\{devPort\} --strictPort/u,
  );
  assert.match(source, /wait-on tcp:127\.0\.0\.1:\$\{devPort\}/u);
});

test("passes the source provider catalog to Electron", async () => {
  const source = await readFile(scriptUrl, "utf8");

  assert.match(
    source,
    /CATALYST_PROVIDER_CATALOG_FILE: path\.join\(codexDir, "example\.toml"\)/u,
  );
});

test("uses a fixed source-skills development data root isolated from the installed app", async (context) => {
  const codexDir = await mkdtemp(path.join(tmpdir(), "catalyst-codex-data-"));
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);

  const scriptPath = fileURLToPath(scriptUrl);
  const installedData = path.join(codexDir, "installed-data");
  const localAppData = path.join(
    path.parse(codexDir).root,
    "catalyst-test-local-app-data",
  );
  const environment = {
    ...process.env,
    CATALYST_CODEX_DIR: codexDir,
    CATALYST_DATA_ROOT: installedData,
    LOCALAPPDATA: localAppData,
  };
  delete environment.CATALYST_DEV_DATA_ROOT;
  const first = await runFile(process.execPath, [scriptPath, "--dry-run"], {
    env: environment,
  });
  const second = await runFile(process.execPath, [scriptPath, "--dry-run"], {
    env: {
      ...environment,
      CATALYST_DATA_ROOT: path.join(codexDir, "other-installed-data"),
    },
  });

  const dataRootLine = /^  CATALYST_DATA_ROOT = (.+)$/mu;
  const firstDataRoot = dataRootLine.exec(first.stdout)?.[1];
  const secondDataRoot = dataRootLine.exec(second.stdout)?.[1];
  assert.ok(firstDataRoot);
  assert.equal(secondDataRoot, firstDataRoot);
  const worktreeId = createHash("sha256")
    .update(path.resolve(path.dirname(scriptPath), ".."))
    .digest("hex")
    .slice(0, 16);
  assert.equal(
    firstDataRoot,
    path.join(localAppData, "CatalystDevelopment", "development", worktreeId),
  );
  assert.notEqual(firstDataRoot, installedData);

  const backgroundUsageWal = path.join(
    firstDataRoot,
    "codex-home",
    "development",
    "f".repeat(16),
    "f".repeat(64),
    "background-usage.sqlite3-wal",
  );
  assert.ok(
    backgroundUsageWal.length <= 259,
    `development data root leaves an unusable ${backgroundUsageWal.length}-character SQLite WAL path`,
  );
});

test("reuses the legacy default development data root", async (context) => {
  const fixtureRoot = await mkdtemp(
    path.join(tmpdir(), "catalyst-source-legacy-data-"),
  );
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const codexDir = path.join(fixtureRoot, "codex");
  const localAppData = path.join(fixtureRoot, "local-app-data");
  const developmentRoot = path.join(localAppData, "CatalystDevelopment");
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await mkdir(developmentRoot, { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);
  await writeFile(
    path.join(developmentRoot, ".catalyst-data-root.json"),
    `${JSON.stringify({ schemaVersion: 1, app: "catalyst-workbench" })}\n`,
  );

  const environment = {
    ...process.env,
    CATALYST_CODEX_DIR: codexDir,
    CATALYST_DATA_ROOT: "",
    LOCALAPPDATA: localAppData,
  };
  delete environment.CATALYST_DEV_DATA_ROOT;
  const { stdout } = await runFile(
    process.execPath,
    [fileURLToPath(scriptUrl), "--dry-run"],
    { env: environment },
  );

  assert.match(
    stdout,
    new RegExp(
      `^  CATALYST_DATA_ROOT = ${developmentRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      "mu",
    ),
  );
});

test("uses an explicitly configured development data root exactly", async (context) => {
  const codexDir = await mkdtemp(
    path.join(tmpdir(), "catalyst-source-configured-data-"),
  );
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);
  const developmentRoot = path.join(codexDir, "reusable-development-data");

  const { stdout } = await runFile(
    process.execPath,
    [fileURLToPath(scriptUrl), "--dry-run"],
    {
      env: {
        ...process.env,
        CATALYST_CODEX_DIR: codexDir,
        CATALYST_DATA_ROOT: "",
        CATALYST_DEV_DATA_ROOT: developmentRoot,
      },
    },
  );

  assert.match(
    stdout,
    new RegExp(
      `^  CATALYST_DATA_ROOT = ${developmentRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      "mu",
    ),
  );
});

test("rejects an active production root as the development data root", async (context) => {
  const codexDir = await mkdtemp(
    path.join(tmpdir(), "catalyst-source-production-data-"),
  );
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);
  const activeProductionRoot = path.join(codexDir, "active-production-data");

  await assert.rejects(
    runFile(process.execPath, [fileURLToPath(scriptUrl), "--dry-run"], {
      env: {
        ...process.env,
        CATALYST_CODEX_DIR: codexDir,
        CATALYST_DATA_ROOT: activeProductionRoot,
        CATALYST_DEV_DATA_ROOT: activeProductionRoot,
      },
    }),
    (error) => error.stderr.includes("active production Catalyst data root"),
  );
});

test("bypasses the outbound proxy for the default Product Account host", async (context) => {
  const codexDir = await mkdtemp(
    path.join(tmpdir(), "catalyst-codex-auth-host-"),
  );
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);

  const environment = {
    ...process.env,
    CATALYST_CODEX_DIR: codexDir,
    NO_PROXY: "127.0.0.1",
  };
  delete environment.CATALYST_AUTH_BASE_URL;
  const { stdout } = await runFile(
    process.execPath,
    [fileURLToPath(scriptUrl), "--dry-run"],
    { env: environment },
  );

  assert.match(
    stdout,
    /NO_PROXY = 127\.0\.0\.1,auth\.wisetokenai\.com,easybacktest\.cn/u,
  );
});

test("keeps source-skills development on the strict standard port", async () => {
  const source = await readFile(scriptUrl, "utf8");
  assert.match(source, /launchSourceSkillsDesktop/u);
  assert.doesNotMatch(source, /wait-on tcp:127\.0\.0\.1:1420/u);
});

test("resolves relative CARGO_TARGET_DIR independently for both source checkouts", async (context) => {
  const codexDir = await mkdtemp(path.join(tmpdir(), "catalyst-codex-target-"));
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);

  const scriptPath = fileURLToPath(scriptUrl);
  const { stdout } = await runFile(
    process.execPath,
    [scriptPath, "--dry-run"],
    {
      env: {
        ...process.env,
        CATALYST_CODEX_DIR: codexDir,
        CATALYST_DEV_DATA_ROOT: path.join(codexDir, "isolated-data"),
        CATALYST_DEV_USE_PRODUCTION_HOME: "",
        CARGO_TARGET_DIR: path.join("custom", "cargo-target"),
      },
    },
  );
  const executableSuffix = process.platform === "win32" ? ".exe" : "";
  const workbenchRoot = path.resolve(path.dirname(scriptPath), "..");

  assert.match(
    stdout,
    new RegExp(
      path
        .join(
          codexDir,
          "custom",
          "cargo-target",
          "debug",
          `catalyst-app-server${executableSuffix}`,
        )
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "u",
    ),
  );
  assert.match(
    stdout,
    new RegExp(
      path
        .join(
          workbenchRoot,
          "custom",
          "cargo-target",
          "debug",
          `catalyst-core-service${executableSuffix}`,
        )
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "u",
    ),
  );
  assert.match(
    stdout,
    new RegExp(
      `CATALYST_DATA_ROOT = ${path.join(codexDir, "isolated-data")}`.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&",
      ),
      "u",
    ),
  );
});

test("can isolate only the Codex source build target from a locked default cache", async (context) => {
  const codexDir = await mkdtemp(
    path.join(tmpdir(), "catalyst-codex-isolated-target-"),
  );
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);

  const scriptPath = fileURLToPath(scriptUrl);
  const workbenchRoot = path.resolve(path.dirname(scriptPath), "..");
  const { stdout } = await runFile(
    process.execPath,
    [scriptPath, "--dry-run"],
    {
      env: {
        ...process.env,
        CATALYST_CODEX_DIR: codexDir,
        CATALYST_CODEX_CARGO_TARGET_DIR: "isolated-codex-target",
        CARGO_TARGET_DIR: "",
      },
    },
  );
  const executableSuffix = process.platform === "win32" ? ".exe" : "";

  assert.match(
    stdout,
    new RegExp(
      path
        .join(
          codexDir,
          "isolated-codex-target",
          "debug",
          `catalyst-app-server${executableSuffix}`,
        )
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "u",
    ),
  );
  assert.match(
    stdout,
    new RegExp(
      path
        .join(
          workbenchRoot,
          "target",
          "debug",
          `catalyst-core-service${executableSuffix}`,
        )
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "u",
    ),
  );
});

test("rejects a relative source-skills data root before building", async (context) => {
  const codexDir = await mkdtemp(
    path.join(tmpdir(), "catalyst-codex-data-root-"),
  );
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);

  await assert.rejects(
    runFile(process.execPath, [fileURLToPath(scriptUrl), "--dry-run"], {
      env: {
        ...process.env,
        CATALYST_CODEX_DIR: codexDir,
        CATALYST_DEV_DATA_ROOT: "relative-data",
        CATALYST_DEV_USE_PRODUCTION_HOME: "",
      },
    }),
    (error) =>
      error.stderr.includes("CATALYST_DEV_DATA_ROOT must be an absolute path"),
  );
});

test("rejects the retired production-layout development escape hatch", async (context) => {
  const codexDir = await mkdtemp(
    path.join(tmpdir(), "catalyst-codex-data-conflict-"),
  );
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);

  await assert.rejects(
    runFile(process.execPath, [fileURLToPath(scriptUrl), "--dry-run"], {
      env: {
        ...process.env,
        CATALYST_CODEX_DIR: codexDir,
        CATALYST_DEV_DATA_ROOT: path.join(codexDir, "isolated-data"),
        CATALYST_DEV_USE_PRODUCTION_HOME: "1",
      },
    }),
    (error) => error.stderr.includes("is forbidden"),
  );
});

test("uses the dedicated source-skills mock data root", async (context) => {
  const codexDir = await mkdtemp(
    path.join(tmpdir(), "catalyst-codex-mock-root-"),
  );
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir);

  const { stdout } = await runFile(
    process.execPath,
    [fileURLToPath(scriptUrl), "--dry-run"],
    {
      env: {
        ...process.env,
        CATALYST_CODEX_DIR: codexDir,
        CATALYST_DEV_DATA_ROOT: "",
        CATALYST_DEV_USE_PRODUCTION_HOME: "",
        CATALYST_PRODUCT_ACCOUNT_AUTHORITY: "mock",
      },
    },
  );
  assert.match(
    stdout,
    /CatalystDevelopment[/\\]development[/\\][0-9a-f]{16}[/\\]mock-product-account/u,
  );
});

test("fails before building when the source PPT Pro Skill and Local Backend pin differ", async (context) => {
  const codexDir = await mkdtemp(
    path.join(tmpdir(), "catalyst-codex-ppt-version-"),
  );
  context.after(() => rm(codexDir, { recursive: true, force: true }));
  await mkdir(path.join(codexDir, "skills"), { recursive: true });
  await writeFile(path.join(codexDir, "Cargo.toml"), "[workspace]\n");
  await writeFile(path.join(codexDir, "skills", "catalog.toml"), "[skills]\n");
  await writePptProManifest(codexDir, "9.9.9");

  await assert.rejects(
    runFile(process.execPath, [fileURLToPath(scriptUrl), "--dry-run"], {
      env: { ...process.env, CATALYST_CODEX_DIR: codexDir },
    }),
    (error) => {
      assert.equal(error.code, 1);
      assert.ok(error.stderr.includes(`PPT Pro source Skill 9.9.9 does not match the Local Backend pin ${corePptProVersion}`));
      assert.doesNotMatch(error.stderr, /building debug/u);
      return true;
    },
  );
});
