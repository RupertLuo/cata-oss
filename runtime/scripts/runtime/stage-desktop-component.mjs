import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readlink,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  canonicalJsonValue,
  componentFingerprint,
  desktopComponentNames,
} from "./desktop-component-inputs.mjs";

const execFileAsync = promisify(execFile);
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "../..");

function fail(message) {
  throw new Error(`desktop component staging: ${message}`);
}

async function run(executable, args) {
  try {
    await execFileAsync(executable, args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30 * 60 * 1000,
      windowsHide: true,
    });
  } catch (error) {
    const detail = `${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim();
    throw new Error(`${path.basename(executable)} failed${detail ? `: ${detail}` : ""}`, { cause: error });
  }
}

function isInsideRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".."
    && !relative.startsWith(`..${path.sep}`));
}

async function assertSafeTree(root) {
  const rootItem = await lstat(root);
  if (!rootItem.isDirectory() || rootItem.isSymbolicLink()) fail(`component root is not an ordinary directory: ${root}`);
  const canonicalRoot = await realpath(root);
  const visit = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const pathname = path.join(directory, entry.name);
      const item = await lstat(pathname);
      if (item.isSymbolicLink()) {
        const target = await readlink(pathname);
        if (path.isAbsolute(target)) fail(`component contains an absolute symbolic link: ${pathname}`);
        let canonicalTarget;
        try {
          canonicalTarget = await realpath(pathname);
        } catch (error) {
          fail(`component contains a dangling or cyclic symbolic link: ${pathname}: ${error.code ?? "unknown"}`);
        }
        if (!isInsideRoot(canonicalRoot, canonicalTarget)) {
          fail(`symbolic link escapes the component root: ${pathname}`);
        }
        continue;
      }
      if (item.isDirectory()) await visit(pathname);
      else if (!item.isFile()) fail(`component contains a non-file entry: ${pathname}`);
    }
  };
  await visit(root);
}

async function defaultVerifySource({ component, funasrRoot }) {
  if (component === "funasr") {
    if (!funasrRoot) fail("funasrRoot is required for FunASR staging");
    await assertSafeTree(path.resolve(funasrRoot));
  }
}

async function defaultPrepareDocument({ platform, component, destination, cacheRoot }) {
  if (platform === "windows-x64") {
    await run("pwsh", [
      "-NoProfile",
      "-File",
      path.join(repositoryRoot, "scripts/windows/prepare-document-runtime.ps1"),
      "-Destination",
      destination,
      "-DestinationRoot",
      path.dirname(destination),
      "-CacheDir",
      path.join(cacheRoot, "document-runtime"),
      "-CacheRoot",
      cacheRoot,
      "-Component",
      component,
    ]);
    return;
  }
  await run("/bin/sh", [
    path.join(repositoryRoot, "scripts/macos/prepare-document-runtime.sh"),
    "--destination",
    destination,
    "--arch",
    platform.slice("darwin-".length),
    "--component",
    component,
    "--cache-dir",
    path.join(cacheRoot, "document-runtime"),
  ]);
}

async function defaultPreparePython({ platform, destination, cacheRoot }) {
  await run(process.execPath, [
    path.join(repositoryRoot, "scripts/runtime/prepare-python-runtime.mjs"),
    "--platform",
    platform,
    "--destination",
    path.join(destination, "python"),
    "--cache-dir",
    path.join(cacheRoot, "python"),
  ]);
}

async function defaultPreparePowerShell({ destination, cacheRoot }) {
  const componentRoot = path.join(destination, "powershell");
  await run("pwsh", [
    "-NoProfile",
    "-File",
    path.join(repositoryRoot, "scripts/windows/prepare-powershell-runtime.ps1"),
    "-Destination",
    path.join(componentRoot, "7"),
    "-CacheDir",
    path.join(cacheRoot, "powershell"),
  ]);
  await cp(
    path.join(repositoryRoot, "packaging/windows/Catalyst.Profile.ps1"),
    path.join(componentRoot, "7/Catalyst.Profile.ps1"),
  );
  await cp(
    path.join(repositoryRoot, "packaging/windows/powershell-runtime.lock.json"),
    path.join(componentRoot, "runtime.lock.json"),
  );
}

async function defaultPrepareFunAsr({ destination, funasrRoot }) {
  if (!funasrRoot) fail("funasrRoot is required for FunASR staging");
  await cp(path.resolve(funasrRoot), path.join(destination, "funasr"), {
    recursive: true,
    force: false,
    errorOnExist: true,
    verbatimSymlinks: true,
  });
}

const defaultOperations = Object.freeze({
  verifySource: defaultVerifySource,
  prepareDocument: defaultPrepareDocument,
  preparePython: defaultPreparePython,
  preparePowerShell: defaultPreparePowerShell,
  prepareFunAsr: defaultPrepareFunAsr,
});

async function matchingCache(output, component, canonicalInput) {
  try {
    const [inputText, componentItem, entries] = await Promise.all([
      readFile(path.join(output, "component-input.json"), "utf8"),
      lstat(path.join(output, component)),
      readdir(output),
    ]);
    return inputText === canonicalInput
      && componentItem.isDirectory()
      && !componentItem.isSymbolicLink()
      && entries.sort().join("\n") === ["component-input.json", component].sort().join("\n");
  } catch {
    return false;
  }
}

export async function stageDesktopComponent({
  platform,
  component,
  output,
  cacheRoot,
  funasrRoot,
  inputDocument,
  operations = defaultOperations,
}) {
  if (!desktopComponentNames(platform).includes(component)) fail(`${component} is not supported on ${platform}`);
  if (!output || !cacheRoot) fail("output and cacheRoot are required");
  const canonicalDocument = canonicalJsonValue(inputDocument);
  if (
    canonicalDocument.schemaVersion !== 1
    || canonicalDocument.platform !== platform
    || canonicalDocument.component !== component
  ) {
    fail("inputDocument does not identify the selected component");
  }
  const canonicalInput = `${JSON.stringify(canonicalDocument, null, 2)}\n`;
  const resolvedOutput = path.resolve(output);
  const resolvedCache = path.resolve(cacheRoot);
  await operations.verifySource({ platform, component, funasrRoot, inputDocument: canonicalDocument, cacheRoot: resolvedCache });
  if (await matchingCache(resolvedOutput, component, canonicalInput)) {
    await assertSafeTree(path.join(resolvedOutput, component));
    return { root: resolvedOutput, component, fingerprint: componentFingerprint(canonicalDocument), cacheHit: true };
  }

  const parent = path.dirname(resolvedOutput);
  const name = path.basename(resolvedOutput);
  const nonce = randomUUID();
  const incoming = path.join(parent, `.${name}.incoming-${nonce}`);
  const previous = path.join(parent, `.${name}.previous-${nonce}`);
  await mkdir(parent, { recursive: true });
  await rm(incoming, { recursive: true, force: true });
  await rm(previous, { recursive: true, force: true });
  await mkdir(incoming, { recursive: true });
  let movedPrevious = false;
  try {
    const common = {
      platform,
      component,
      destination: incoming,
      cacheRoot: resolvedCache,
      funasrRoot,
      inputDocument: canonicalDocument,
    };
    if (["node", "pandoc"].includes(component)) {
      await operations.prepareDocument(common);
    } else if (component === "python") {
      await operations.preparePython(common);
    } else if (component === "powershell") {
      await operations.preparePowerShell(common);
    } else if (component === "funasr") {
      await operations.prepareFunAsr(common);
    }
    await assertSafeTree(path.join(incoming, component));
    const beforeManifest = await readdir(incoming);
    if (beforeManifest.length !== 1 || beforeManifest[0] !== component) {
      fail(`stager produced files outside the ${component} subtree`);
    }
    await writeFile(path.join(incoming, "component-input.json"), canonicalInput, { encoding: "utf8", flag: "wx" });
    try {
      await rename(resolvedOutput, previous);
      movedPrevious = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      await rename(incoming, resolvedOutput);
    } catch (error) {
      if (movedPrevious) await rename(previous, resolvedOutput);
      movedPrevious = false;
      throw error;
    }
    if (movedPrevious) await rm(previous, { recursive: true, force: true });
    return { root: resolvedOutput, component, fingerprint: componentFingerprint(canonicalDocument), cacheHit: false };
  } finally {
    await rm(incoming, { recursive: true, force: true });
    if (!movedPrevious) await rm(previous, { recursive: true, force: true });
  }
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!value || !["--platform", "--component", "--output", "--cache-root", "--funasr-root", "--input-document"].includes(key)) {
      fail(`unknown or incomplete argument: ${key}`);
    }
    options[key.slice(2).replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase())] = value;
  }
  for (const name of ["platform", "component", "output", "cacheRoot", "inputDocument"]) {
    if (!options[name]) fail(`--${name.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)} is required`);
  }
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  const inputDocument = JSON.parse(await readFile(path.resolve(options.inputDocument), "utf8"));
  const result = await stageDesktopComponent({ ...options, inputDocument });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(JSON.stringify({ ok: false, message: error.message }));
    process.exitCode = 1;
  }
}
