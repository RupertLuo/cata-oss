#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import {
  cp, lstat, mkdir, readFile, readlink, readdir, realpath, rename, rm, writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  canonicalJsonValue,
  componentInputFingerprint,
  validateComponentInputDocument,
} from "./desktop-runtime-component-identity.mjs";

export async function stageDesktopRuntimeComponent({
  platform,
  component,
  output,
  funasrRoot,
  inputDocument,
}) {
  validateComponentInputDocument(inputDocument);
  if (inputDocument.platform !== platform || inputDocument.component !== component
    || component !== "funasr" || !funasrRoot) {
    throw new Error("desktop Runtime staging identity is invalid");
  }
  const source = path.resolve(funasrRoot);
  await assertSafeTree(source);
  const destination = path.resolve(output);
  const parent = path.dirname(destination);
  const incoming = path.join(parent, `.${path.basename(destination)}.incoming-${randomUUID()}`);
  await mkdir(parent, { recursive: true });
  await rm(incoming, { recursive: true, force: true });
  await mkdir(incoming, { recursive: true });
  try {
    await cp(source, path.join(incoming, component), {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
    await assertSafeTree(path.join(incoming, component));
    await writeFile(
      path.join(incoming, "component-input.json"),
      `${JSON.stringify(canonicalJsonValue(inputDocument), null, 2)}\n`,
      { encoding: "utf8", flag: "wx" },
    );
    try {
      await rename(incoming, destination);
    } catch (error) {
      if (error?.code !== "EEXIST" && error?.code !== "ENOTEMPTY") throw error;
      throw new Error("desktop Runtime staging output already exists");
    }
  } finally {
    await rm(incoming, { recursive: true, force: true });
  }
  return {
    root: destination,
    component,
    fingerprint: componentInputFingerprint(inputDocument),
  };
}

async function assertSafeTree(root) {
  const metadata = await lstat(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("desktop Runtime component root is not an ordinary directory");
  }
  const canonicalRoot = await realpath(root);
  const visit = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name);
      const item = await lstat(candidate);
      if (item.isSymbolicLink()) {
        const target = await readlink(candidate);
        if (path.isAbsolute(target)) throw new Error("desktop Runtime component contains an absolute symlink");
        const resolved = await realpath(candidate);
        if (!isContained(canonicalRoot, resolved)) {
          throw new Error("desktop Runtime component symlink escapes its source root");
        }
      } else if (item.isDirectory()) await visit(candidate);
      else if (!item.isFile()) throw new Error("desktop Runtime component contains a non-file entry");
    }
  };
  await visit(root);
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".."
    && !relative.startsWith(`..${path.sep}`));
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

async function runCli() {
  const platform = argument("--platform");
  const component = argument("--component");
  const output = argument("--output");
  const funasrRoot = argument("--funasr-root");
  const inputPath = argument("--input-document");
  if (!platform || !component || !output || !funasrRoot || !inputPath) {
    throw new Error("--platform, --component, --output, --funasr-root, and --input-document are required");
  }
  const inputDocument = JSON.parse(await readFile(path.resolve(inputPath), "utf8"));
  const result = await stageDesktopRuntimeComponent({
    platform, component, output, funasrRoot, inputDocument,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "component staging failed"}\n`);
    process.exitCode = 1;
  });
}
