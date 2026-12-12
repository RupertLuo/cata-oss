#!/usr/bin/env node

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const packer = path.join(scriptDirectory, "pack-single-desktop-runtime-component.py");

export async function packageDesktopRuntimeComponent(options) {
  const python = process.env.CATALYST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const result = await run(python, [
    packer,
    "--platform", options.platform,
    "--component", options.component,
    "--source-root", path.resolve(options.sourceRoot),
    "--output", path.resolve(options.output),
    "--input-fingerprint", options.inputFingerprint,
    "--source-identity", options.sourceIdentity,
  ]);
  const document = JSON.parse(result.stdout.trim().split(/\r?\n/u).at(-1));
  const component = document?.components?.[0];
  if (!exact(document, ["schemaVersion", "platform", "components"])
    || document.schemaVersion !== 2 || document.platform !== options.platform
    || document.components.length !== 1 || !exact(component, [
      "name", "inputFingerprint", "sourceIdentity", "sourcePrefix", "contentId", "archive",
      "length", "sha256", "manifestSha256", "fileCount", "unpackedLength",
    ]) || component.name !== options.component) {
    throw new Error("single desktop Runtime component packer returned an invalid descriptor");
  }
  return document;
}

function exact(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("exit", (status) => status === 0
      ? resolve({ stdout, stderr })
      : reject(new Error(stderr.trim() || `single component packer exited ${status ?? 1}`)));
  });
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

async function runCli() {
  const options = Object.fromEntries([
    "platform", "component", "source-root", "output", "input-fingerprint", "source-identity",
  ].map((name) => [name, argument(`--${name}`)]));
  if (Object.values(options).some((value) => !value)) {
    throw new Error("--platform, --component, --source-root, --output, --input-fingerprint, and --source-identity are required");
  }
  const result = await packageDesktopRuntimeComponent({
    platform: options.platform,
    component: options.component,
    sourceRoot: options["source-root"],
    output: options.output,
    inputFingerprint: options["input-fingerprint"],
    sourceIdentity: options["source-identity"],
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "single component packaging failed"}\n`);
    process.exitCode = 1;
  });
}
