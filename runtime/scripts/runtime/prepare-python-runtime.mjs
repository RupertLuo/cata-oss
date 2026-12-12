import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  copyFile,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "../..");
const defaultLockPath = path.join(repositoryRoot, "packaging/python/python-runtime.lock.json");
const supportedPlatforms = new Map([
  ["windows-x64", { hostPlatform: "win32", hostArch: "x64", target: "x86_64-pc-windows-msvc" }],
  ["darwin-arm64", { hostPlatform: "darwin", hostArch: "arm64", target: "aarch64-apple-darwin" }],
  ["darwin-x64", { hostPlatform: "darwin", hostArch: "x64", target: "x86_64-apple-darwin" }],
]);
export const requiredImports = [
  "_rl_renderPM",
  "docx",
  "flask",
  "lxml.etree",
  "openpyxl",
  "pathops",
  "pdf2image",
  "PIL",
  "pptx",
  "reportlab",
  "svglib",
  "uharfbuzz",
  "xlsxwriter",
  "yaml",
];
const foreignWindowsPipLaunchers = ["t32.exe", "t64-arm.exe", "w32.exe", "w64-arm.exe"];
const TAR = process.platform === "win32"
  ? path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "tar.exe")
  : "/usr/bin/tar";

export class PythonRuntimeError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "PythonRuntimeError";
    this.code = code;
  }
}

function fail(code, message, options) {
  throw new PythonRuntimeError(code, message, options);
}

function exactProperties(value, expected, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("python_runtime_lock_invalid", `${label} must be an object`);
  }
  const actual = Object.keys(value).sort().join("\n");
  const wanted = [...expected].sort().join("\n");
  if (actual !== wanted) fail("python_runtime_lock_invalid", `${label} properties are invalid`);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function isolatedPythonEnvironment(inheritedEnv = process.env) {
  return { ...inheritedEnv, PYTHONNOUSERSITE: "1" };
}

export async function pruneForeignPipLaunchers(root, platform) {
  if (platform !== "windows-x64") return;
  const distlib = path.join(root, "Lib", "site-packages", "pip", "_vendor", "distlib");
  await Promise.all(foreignWindowsPipLaunchers.map((name) => (
    rm(path.join(distlib, name), { force: true })
  )));
}

function expectedAssetName(lock, platform) {
  const target = supportedPlatforms.get(platform)?.target;
  return `cpython-${lock.pythonVersion}+${lock.releaseTag}-${target}-install_only_stripped.tar.gz`;
}

export function validatePythonRuntimeLock(lock) {
  exactProperties(
    lock,
    ["schemaVersion", "distribution", "pythonVersion", "releaseTag", "pypiIndexUrl", "platforms"],
    "Python Runtime lock",
  );
  if (
    lock.schemaVersion !== 1
    || lock.distribution !== "astral-sh/python-build-standalone"
    || !/^3\.12\.\d+$/u.test(lock.pythonVersion ?? "")
    || !/^\d{8}$/u.test(lock.releaseTag ?? "")
    || lock.pypiIndexUrl !== "https://pypi.tuna.tsinghua.edu.cn/simple/"
  ) {
    fail("python_runtime_lock_invalid", "Python Runtime identity is invalid");
  }
  exactProperties(lock.platforms, [...supportedPlatforms.keys()], "Python Runtime platforms");
  for (const platform of supportedPlatforms.keys()) {
    const entry = lock.platforms[platform];
    exactProperties(
      entry,
      ["asset", "executable", "requirements", "requirementsSha256"],
      `Python Runtime ${platform}`,
    );
    exactProperties(entry.asset, ["name", "url", "length", "sha256"], `Python Runtime ${platform} asset`);
    const assetName = expectedAssetName(lock, platform);
    const expectedUrl = `https://mirrors.aliyun.com/github/releases/astral-sh/python-build-standalone/${lock.releaseTag}/${encodeURIComponent(assetName)}`;
    const executable = platform === "windows-x64" ? "python.exe" : "bin/python3";
    const requirements = `skills/documents/runtime-requirements-${platform}.lock.txt`;
    if (
      entry.asset.name !== assetName
      || entry.asset.url !== expectedUrl
      || !Number.isSafeInteger(entry.asset.length)
      || entry.asset.length < 1
      || !/^[0-9a-f]{64}$/u.test(entry.asset.sha256 ?? "")
      || entry.executable !== executable
      || entry.requirements !== requirements
      || !/^[0-9a-f]{64}$/u.test(entry.requirementsSha256 ?? "")
    ) {
      fail("python_runtime_lock_invalid", `Python Runtime ${platform} identity is invalid`);
    }
  }
  return lock;
}

export function parsePinnedRequirements(text) {
  const packages = new Map();
  let hashes = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s*--hash=sha256:[0-9a-f]{64}(?:\s*\\)?$/u.test(line)) {
      hashes += 1;
      continue;
    }
    if (!line.trim() || line.startsWith("#") || /^\s/u.test(line)) continue;
    const match = /^([A-Za-z0-9_.-]+)==([^\s\\]+)(?:\s*\\)?$/u.exec(line);
    if (!match) fail("python_requirements_invalid", `Unpinned Python requirement: ${line}`);
    packages.set(match[1].toLowerCase().replaceAll("_", "-"), match[2]);
  }
  if (!packages.size || hashes < packages.size) {
    fail("python_requirements_invalid", "Python requirements must be pinned with SHA-256 hashes");
  }
  return packages;
}

async function readIdentity(lockPath, platform, requirementsOverride) {
  let lock;
  try {
    lock = validatePythonRuntimeLock(JSON.parse(await readFile(lockPath, "utf8")));
  } catch (error) {
    if (error instanceof PythonRuntimeError) throw error;
    fail("python_runtime_lock_invalid", `Could not read Python Runtime lock: ${error.message}`, { cause: error });
  }
  const platformEntry = lock.platforms[platform];
  if (!platformEntry) fail("python_runtime_platform_unsupported", `Unsupported platform: ${platform}`);
  const requirementsPath = path.resolve(requirementsOverride ?? path.join(repositoryRoot, platformEntry.requirements));
  const requirementsBytes = await readFile(requirementsPath);
  if (sha256(requirementsBytes) !== platformEntry.requirementsSha256) {
    fail("python_requirements_integrity", `Python requirements digest mismatch for ${platform}`);
  }
  const packages = parsePinnedRequirements(requirementsBytes.toString("utf8"));
  return { lock, platformEntry, requirementsPath, requirementsBytes, packages };
}

async function assertArchive(pathname, asset) {
  const item = await stat(pathname);
  const bytes = await readFile(pathname);
  if (!item.isFile() || item.size !== asset.length || sha256(bytes) !== asset.sha256) {
    fail("python_runtime_archive_integrity", "Python Runtime archive integrity mismatch");
  }
}

async function verifiedArchive(asset, cacheDirectory) {
  await mkdir(cacheDirectory, { recursive: true });
  const destination = path.join(cacheDirectory, asset.name);
  try {
    await access(destination);
    await assertArchive(destination, asset);
    return destination;
  } catch (error) {
    if (error instanceof PythonRuntimeError) throw error;
  }
  const temporary = path.join(cacheDirectory, `.${randomUUID()}.download`);
  try {
    let response;
    try {
      response = await fetch(asset.url, { redirect: "follow" });
    } catch (error) {
      fail("python_runtime_download_failed", `Could not download Python Runtime: ${error.message}`, { cause: error });
    }
    if (!response.ok) fail("python_runtime_download_failed", `Could not download Python Runtime: HTTP ${response.status}`);
    await writeFile(temporary, Buffer.from(await response.arrayBuffer()), { flag: "wx" });
    await assertArchive(temporary, asset);
    await rename(temporary, destination);
    return destination;
  } finally {
    await rm(temporary, { force: true });
  }
}

async function validateArchiveEntries(archive) {
  const { stdout } = await execFileAsync(TAR, ["-tzf", archive], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const entries = stdout.split(/\r?\n/u).filter(Boolean).map((entry) => entry.replaceAll("\\", "/"));
  if (!entries.length || entries.some((entry) => {
    const normalized = entry.replace(/^\.\//u, "");
    return (
      (normalized !== "python" && normalized !== "python/" && !normalized.startsWith("python/"))
      || normalized.startsWith("/")
      || normalized.split("/").includes("..")
    );
  })) {
    fail("python_runtime_archive_unsafe", "Python Runtime archive contains an unsafe path");
  }
}

async function run(executable, args, options = {}) {
  try {
    return await execFileAsync(executable, args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: options.timeout ?? 120_000,
      windowsHide: true,
      env: options.env ?? process.env,
    });
  } catch (error) {
    const detail = `${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim();
    fail(options.code ?? "python_runtime_command_failed", `${options.label ?? executable} failed${detail ? `: ${detail}` : ""}`, { cause: error });
  }
}

function runtimeIdentity(lock, platform, entry) {
  return {
    schemaVersion: 1,
    platform,
    distribution: lock.distribution,
    pythonVersion: lock.pythonVersion,
    releaseTag: lock.releaseTag,
    pypiIndexUrl: lock.pypiIndexUrl,
    executable: entry.executable,
    asset: {
      name: entry.asset.name,
      length: entry.asset.length,
      sha256: entry.asset.sha256,
    },
    requirements: {
      name: "requirements.lock.txt",
      sha256: entry.requirementsSha256,
    },
  };
}

async function probeRuntime(root, identity) {
  const executable = path.join(root, ...identity.platformEntry.executable.split("/"));
  let canonicalRoot;
  let canonicalExecutable;
  try {
    [canonicalRoot, canonicalExecutable] = await Promise.all([realpath(root), realpath(executable)]);
  } catch (error) {
    fail("python_runtime_missing", "Python Runtime executable is missing", { cause: error });
  }
  const prefix = `${canonicalRoot}${path.sep}`;
  if (!canonicalExecutable.startsWith(prefix)) fail("python_runtime_unsafe", "Python Runtime executable escapes its root");
  const packageObject = Object.fromEntries(identity.packages);
  const probe = [
    "import importlib, importlib.metadata, json, sys",
    `expected_version = ${JSON.stringify(identity.lock.pythonVersion)}`,
    `expected_packages = json.loads(${JSON.stringify(JSON.stringify(packageObject))})`,
    `modules = json.loads(${JSON.stringify(JSON.stringify(requiredImports))})`,
    "assert '.'.join(map(str, sys.version_info[:3])) == expected_version, sys.version",
    "for name, version in expected_packages.items():",
    "    actual = importlib.metadata.version(name)",
    "    assert actual == version, (name, actual, version)",
    "for name in modules:",
    "    importlib.import_module(name)",
    "print(json.dumps({'python': expected_version, 'packages': expected_packages}, sort_keys=True))",
  ].join("\n");
  await run(canonicalExecutable, ["-I", "-c", probe], {
    code: "python_runtime_probe_failed",
    label: "Python Runtime probe",
    env: isolatedPythonEnvironment(),
  });
  const expected = runtimeIdentity(identity.lock, identity.platform, identity.platformEntry);
  let actual;
  try {
    actual = JSON.parse(await readFile(path.join(root, "runtime.lock.json"), "utf8"));
  } catch (error) {
    fail("python_runtime_identity_missing", "Python Runtime identity is missing", { cause: error });
  }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail("python_runtime_identity_mismatch", "Python Runtime identity does not match the source lock");
  }
  const installedRequirements = await readFile(path.join(root, "requirements.lock.txt"));
  if (sha256(installedRequirements) !== identity.platformEntry.requirementsSha256) {
    fail("python_requirements_integrity", "Installed Python requirements digest mismatch");
  }
}

export async function publishPreparedRuntime(prepared, destination, probe) {
  await rename(prepared, destination);
  try {
    await probe(destination);
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

async function prepareRuntime(destination, cacheDirectory, identity) {
  const host = supportedPlatforms.get(identity.platform);
  if (process.platform !== host.hostPlatform || process.arch !== host.hostArch) {
    fail(
      "python_runtime_host_mismatch",
      `${identity.platform} Python Runtime requires ${host.hostPlatform}/${host.hostArch}, got ${process.platform}/${process.arch}`,
    );
  }
  try {
    await access(destination);
    fail("python_runtime_destination_exists", "Python Runtime destination already exists");
  } catch (error) {
    if (error instanceof PythonRuntimeError) throw error;
  }
  const archive = await verifiedArchive(identity.platformEntry.asset, path.join(cacheDirectory, "archives"));
  await validateArchiveEntries(archive);
  const parent = path.dirname(destination);
  await mkdir(parent, { recursive: true });
  const work = path.join(parent, `.python-incoming-${randomUUID()}`);
  await mkdir(work);
  try {
    await run(TAR, ["-xzf", archive, "-C", work], {
      code: "python_runtime_extract_failed",
      label: "Python Runtime extraction",
    });
    const root = path.join(work, "python");
    const executable = path.join(root, ...identity.platformEntry.executable.split("/"));
    const pythonEnv = isolatedPythonEnvironment();
    try {
      await run(executable, ["-m", "pip", "--version"], {
        code: "python_runtime_pip_missing",
        label: "Python pip probe",
        env: pythonEnv,
      });
    } catch (error) {
      if (!(error instanceof PythonRuntimeError)) throw error;
      await run(executable, ["-m", "ensurepip", "--upgrade"], {
        code: "python_runtime_pip_missing",
        label: "Python ensurepip",
        env: pythonEnv,
      });
    }
    await run(executable, [
      "-m", "pip", "install",
      "--disable-pip-version-check",
      "--no-input",
      "--no-compile",
      "--only-binary=:all:",
      "--require-hashes",
      "--index-url", identity.lock.pypiIndexUrl,
      "--cache-dir", path.join(cacheDirectory, "pip"),
      "--requirement", identity.requirementsPath,
    ], {
      timeout: 300_000,
      code: "python_requirements_install_failed",
      label: "Python requirements installation",
      env: pythonEnv,
    });
    await pruneForeignPipLaunchers(root, identity.platform);
    await copyFile(identity.requirementsPath, path.join(root, "requirements.lock.txt"));
    await writeFile(
      path.join(root, "runtime.lock.json"),
      `${JSON.stringify(runtimeIdentity(identity.lock, identity.platform, identity.platformEntry), null, 2)}\n`,
      "utf8",
    );
    await publishPreparedRuntime(
      root,
      destination,
      (candidate) => probeRuntime(candidate, identity),
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function parseArguments(argv) {
  const options = { dryRun: false, verifyOnly: false };
  for (let index = 0; index < argv.length;) {
    const key = argv[index];
    if (key === "--dry-run" || key === "--verify-only") {
      options[key === "--dry-run" ? "dryRun" : "verifyOnly"] = true;
      index += 1;
      continue;
    }
    const value = argv[index + 1];
    if (!["--platform", "--destination", "--cache-dir", "--lock", "--requirements"].includes(key) || value === undefined) {
      fail("python_runtime_arguments_invalid", `Unknown or incomplete argument: ${key}`);
    }
    options[key.slice(2).replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase())] = value;
    index += 2;
  }
  if (!supportedPlatforms.has(options.platform) || !options.destination) {
    fail("python_runtime_arguments_invalid", "--platform and --destination are required");
  }
  if (!options.dryRun && !options.verifyOnly && !options.cacheDir) {
    fail("python_runtime_arguments_invalid", "--cache-dir is required when preparing a Runtime");
  }
  if (options.dryRun && options.verifyOnly) {
    fail("python_runtime_arguments_invalid", "--dry-run and --verify-only are mutually exclusive");
  }
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  const lockPath = path.resolve(options.lock ?? defaultLockPath);
  const loaded = await readIdentity(lockPath, options.platform, options.requirements);
  const identity = { ...loaded, platform: options.platform };
  const destination = path.resolve(options.destination);
  if (options.dryRun) {
    process.stdout.write(`${JSON.stringify({
      platform: options.platform,
      destination,
      executable: path.join(destination, ...loaded.platformEntry.executable.split("/")),
      requirements: loaded.requirementsPath,
      pythonVersion: loaded.lock.pythonVersion,
    })}\n`);
    return;
  }
  if (options.verifyOnly) {
    await probeRuntime(destination, identity);
    process.stdout.write(`Python Runtime verification passed: ${destination}\n`);
    return;
  }
  await prepareRuntime(destination, path.resolve(options.cacheDir), identity);
  process.stdout.write(`PYTHON_RUNTIME=${destination}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(JSON.stringify({ ok: false, code: error.code ?? "python_runtime_failed", message: error.message }));
    process.exitCode = 1;
  }
}
