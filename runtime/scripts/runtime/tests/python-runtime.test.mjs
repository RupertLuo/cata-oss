import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as pythonRuntime from "../prepare-python-runtime.mjs";

const {
  parsePinnedRequirements,
  validatePythonRuntimeLock,
} = pythonRuntime;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const lockPath = path.join(repoRoot, "packaging/python/python-runtime.lock.json");
const presentationCorePath = path.join(
  repoRoot,
  "packaging/python/presentation-core-dependencies.json",
);

function normalizePythonDistribution(name) {
  return name.toLowerCase().replaceAll("_", "-");
}

test("Python Runtime lock pins reviewed Windows and macOS assets", () => {
  const lock = validatePythonRuntimeLock(JSON.parse(readFileSync(lockPath, "utf8")));
  assert.equal(lock.pythonVersion, "3.12.13");
  assert.equal(lock.pypiIndexUrl, "https://pypi.tuna.tsinghua.edu.cn/simple/");
  assert.deepEqual(Object.keys(lock.platforms), ["windows-x64", "darwin-arm64", "darwin-x64"]);
  for (const [platform, entry] of Object.entries(lock.platforms)) {
    assert.match(entry.asset.url, /^https:\/\/mirrors\.aliyun\.com\/github\/releases\/astral-sh\/python-build-standalone\//u);
    assert.match(entry.asset.sha256, /^[0-9a-f]{64}$/u);
    assert.equal(
      entry.requirements,
      `skills/documents/runtime-requirements-${platform}.lock.txt`,
    );
  }
});

test("every platform requirements lock is fully pinned with hashes", () => {
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  for (const [platform, entry] of Object.entries(lock.platforms)) {
    const packages = parsePinnedRequirements(readFileSync(path.join(repoRoot, entry.requirements), "utf8"));
    const expectedPackages = [
      "blinker",
      "charset-normalizer",
      "click",
      "contourpy",
      "cssselect2",
      "cycler",
      "et-xmlfile",
      "flask",
      "fonttools",
      "itsdangerous",
      "jinja2",
      "kiwisolver",
      "lxml",
      "markupsafe",
      "matplotlib",
      "numpy",
      "openpyxl",
      "packaging",
      "pandas",
      "pdf2image",
      "pillow",
      "pyparsing",
      "python-dateutil",
      "python-docx",
      "python-pptx",
      "pyyaml",
      "reportlab",
      "rl-renderpm",
      "seaborn",
      "six",
      "skia-pathops",
      "svglib",
      "tinycss2",
      "typing-extensions",
      "uharfbuzz",
      "webencodings",
      "werkzeug",
      "xlsxwriter",
    ];
    if (platform === "windows-x64") {
      expectedPackages.push("tzdata");
      expectedPackages.sort();
    }
    assert.deepEqual([...packages.keys()].sort(), expectedPackages);
  }
});

test("every platform lock contains every presentation core distribution", () => {
  const runtimeLock = JSON.parse(readFileSync(lockPath, "utf8"));
  const core = JSON.parse(readFileSync(presentationCorePath, "utf8"));
  const expected = core.packages.map(({ distribution }) => (
    normalizePythonDistribution(distribution)
  ));

  for (const [platform, entry] of Object.entries(runtimeLock.platforms)) {
    const packages = parsePinnedRequirements(
      readFileSync(path.join(repoRoot, entry.requirements), "utf8"),
    );
    const missing = expected.filter((name) => !packages.has(name));
    assert.deepEqual(missing, [], `${platform} is missing presentation core packages`);
  }
});

test("Runtime final-path probe imports every presentation core module", () => {
  const core = JSON.parse(readFileSync(presentationCorePath, "utf8"));
  const requiredImports = new Set(pythonRuntime.requiredImports ?? []);
  const missing = core.packages
    .flatMap(({ imports }) => imports)
    .filter((name) => !requiredImports.has(name));
  assert.deepEqual(missing, []);
});

test("Runtime final-path probe imports packaged SVG renderer fallback", () => {
  const requiredImports = new Set(pythonRuntime.requiredImports ?? []);
  const missing = ["svglib", "reportlab", "_rl_renderPM"]
    .filter((name) => !requiredImports.has(name));
  assert.deepEqual(missing, []);
});

test("requirements locks keep LF endings in every checkout", () => {
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  for (const entry of Object.values(lock.platforms)) {
    const result = execFileSync(
      "git",
      ["check-attr", "eol", "--", entry.requirements],
      { cwd: repoRoot, encoding: "utf8" },
    ).trim();
    assert.equal(result, `${entry.requirements}: eol: lf`);
  }
});

test("managed Python commands cannot inherit user-site packages", () => {
  const inherited = { PATH: "system", PYTHONNOUSERSITE: "0" };
  assert.deepEqual(
    pythonRuntime.isolatedPythonEnvironment?.(inherited),
    { PATH: "system", PYTHONNOUSERSITE: "1" },
  );
  assert.equal(inherited.PYTHONNOUSERSITE, "0");
});

test("prepared Python Runtime is probed from its final path", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "catalyst-python-publish-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const prepared = path.join(workspace, ".python-incoming", "python");
  const destination = path.join(workspace, "runtime", "python");
  await mkdir(prepared, { recursive: true });
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(path.join(prepared, "runtime.lock.json"), "{}\n");
  let probedPath;

  await pythonRuntime.publishPreparedRuntime(prepared, destination, async (candidate) => {
    probedPath = candidate;
    await access(path.join(candidate, "runtime.lock.json"));
  });

  assert.equal(probedPath, destination);
  await assert.rejects(access(prepared), { code: "ENOENT" });
  await access(destination);
});

test("failed final-path probe removes the invalid Python Runtime", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "catalyst-python-rollback-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const prepared = path.join(workspace, ".python-incoming", "python");
  const destination = path.join(workspace, "runtime", "python");
  await mkdir(prepared, { recursive: true });
  await mkdir(path.dirname(destination), { recursive: true });
  const failure = new Error("native import failed");

  await assert.rejects(
    pythonRuntime.publishPreparedRuntime(prepared, destination, async () => { throw failure; }),
    (error) => error === failure,
  );
  await assert.rejects(access(destination), { code: "ENOENT" });
});

test("Windows x64 Python Runtime removes pip launchers for foreign architectures", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "catalyst-python-launchers-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const distlib = path.join(workspace, "Lib", "site-packages", "pip", "_vendor", "distlib");
  await mkdir(distlib, { recursive: true });
  const launchers = ["t32.exe", "t64-arm.exe", "t64.exe", "w32.exe", "w64-arm.exe", "w64.exe"];
  await Promise.all(launchers.map((name) => writeFile(path.join(distlib, name), name)));

  await pythonRuntime.pruneForeignPipLaunchers(workspace, "windows-x64");

  assert.deepEqual((await readdir(distlib)).sort(), ["t64.exe", "w64.exe"]);
});

test("Python Runtime lock rejects an unreviewed download origin", () => {
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  lock.platforms["windows-x64"].asset.url = "https://example.invalid/python.tar.gz";
  assert.throws(
    () => validatePythonRuntimeLock(lock),
    (error) => error.code === "python_runtime_lock_invalid",
  );
});

test("Python Runtime lock rejects an unreviewed PyPI index", () => {
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  lock.pypiIndexUrl = "https://pypi.org/simple/";
  assert.throws(
    () => validatePythonRuntimeLock(lock),
    (error) => error.code === "python_runtime_lock_invalid",
  );
});

test("requirements parser rejects unpinned packages", () => {
  assert.throws(
    () => parsePinnedRequirements("python-docx>=1.2.0\n"),
    (error) => error.code === "python_requirements_invalid",
  );
});
