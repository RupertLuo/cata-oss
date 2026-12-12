#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  canonicalJsonValue,
  componentInputFingerprint,
  componentSourceIdentity,
  DESKTOP_RUNTIME_TOOL_ROLES,
} from "./desktop-runtime-component-identity.mjs";

const SHA256 = /^[0-9a-f]{64}$/u;

export async function createDesktopRuntimeComponentInputs({
  platform,
  output,
  workbenchRoot = path.resolve("."),
  provenancePath = path.join(workbenchRoot, "runtime/desktop-runtime.provenance.json"),
}) {
  const destination = path.resolve(output);
  const components = ["funasr"];
  const lockedSources = {};
  const toolManifest = {};
  const toolchain = {};
  const signingPolicy = {};
  const archivePolicy = {};
  const funasrLock = await readJson(path.join(workbenchRoot, "runtime/funasr-release.lock.json"));

  for (const component of components) {
    lockedSources[component] = await lockedSource({
      platform, component, funasrLock,
    });
    toolManifest[component] = await componentTools({ component, workbenchRoot });
    toolchain[component] = {
      node: "24.14.0",
      python: "3.12.13",
      target: platform,
    };
    signingPolicy[component] = { executableContent: false, scheme: "none" };
    archivePolicy[component] = {
      compression: "deflate-6",
      format: "zip",
      memberOrder: "utf8-bytewise",
      timestamp: "2026-01-01T00:00:00Z",
    };
  }

  await mkdir(destination, { recursive: true });
  const desired = { schemaVersion: 2, platform, components: [] };
  for (const component of components) {
    const document = canonicalJsonValue({
      schemaVersion: 2,
      platform,
      component,
      lockedSource: lockedSources[component],
      toolManifest: toolManifest[component],
      toolchain: toolchain[component],
      signingPolicy: signingPolicy[component],
      archivePolicy: archivePolicy[component],
    });
    const fingerprint = componentInputFingerprint(document);
    const sourceIdentity = componentSourceIdentity(lockedSources[component]);
    await writeJson(path.join(destination, `${component}.json`), document);
    desired.components.push({ name: component, fingerprint, sourceIdentity });
  }
  desired.components.sort((left, right) => left.name.localeCompare(right.name, "en"));
  await writeJson(path.join(destination, "desired.json"), desired);
  await writeJson(path.join(destination, "active.json"), await activePlatform(provenancePath, platform));
  return desired;
}

async function lockedSource({ platform, component, funasrLock }) {
  if (component !== "funasr") throw new Error("only the FunASR model component may be external");
  const selected = funasrLock.platforms?.[platform];
  if (!selected) throw new Error(`FunASR lock is missing ${platform}`);
  return { ...structuredClone(selected), payload: "models-only" };
}

async function componentTools({ component, workbenchRoot }) {
  if (component !== "funasr") throw new Error("only the FunASR model component may be external");
  const releaseRoot = path.dirname(fileURLToPath(import.meta.url));
  const tools = {
    identity: {
      "component-matrix": path.join(releaseRoot, "create-desktop-runtime-component-matrix.mjs"),
      "component-planner": path.join(releaseRoot, "desktop-runtime-component-plan.mjs"),
      "input-generator": path.join(releaseRoot, "create-desktop-runtime-component-inputs.mjs"),
      "identity-contract": path.join(releaseRoot, "desktop-runtime-component-identity.mjs"),
      "planner-cli": path.join(releaseRoot, "plan-desktop-runtime-components.mjs"),
    },
    materializer: {
      "dependency-lock": path.join(workbenchRoot, "pnpm-lock.yaml"),
      "materialize-wrapper": path.join(releaseRoot, "materialize-funasr-runtime.mjs"),
      "funasr-release-policy": path.join(workbenchRoot, "scripts/funasr-release.mjs"),
      "package-manifest": path.join(workbenchRoot, "package.json"),
    },
    packager: {
      "dependency-lock": path.join(workbenchRoot, "pnpm-lock.yaml"),
      "package-manifest": path.join(workbenchRoot, "package.json"),
      "package-wrapper": path.join(releaseRoot, "package-desktop-runtime-component.mjs"),
      "zip-packager": path.join(releaseRoot, "pack-single-desktop-runtime-component.py"),
    },
    publisher: {
      "activation-policy": path.join(releaseRoot, "create-desktop-runtime-lock-pr.mjs"),
      "dependency-lock": path.join(workbenchRoot, "pnpm-lock.yaml"),
      "fragment-finalizer": path.join(releaseRoot, "merge-desktop-runtime-lock-fragments.mjs"),
      "publish-coordinator": path.join(releaseRoot, "publish-desktop-runtime-components.mjs"),
      "oss-contract": path.join(releaseRoot, "desktop-runtime-oss.mjs"),
      "oss-implementation": path.join(releaseRoot, "desktop-runtime-oss-implementation.mjs"),
      "package-manifest": path.join(workbenchRoot, "package.json"),
      "workflow-contract": path.join(workbenchRoot, ".github/workflows/desktop-runtime-components.yml"),
    },
    stager: {
      "component-stager": path.join(releaseRoot, "stage-desktop-runtime-component.mjs"),
    },
    verifier: {
      "evidence-wrapper": path.join(releaseRoot, "desktop-runtime-component-evidence.mjs"),
      "data-only-verifier": path.join(releaseRoot, "verify-data-only-runtime-component.py"),
    },
  };
  for (const [group, roles] of Object.entries(DESKTOP_RUNTIME_TOOL_ROLES)) {
    if (Object.keys(tools[group]).sort().join("\0") !== [...roles].sort().join("\0")) {
      throw new Error(`desktop Runtime ${group} tool ownership is incomplete`);
    }
  }
  const manifest = {};
  for (const [group, entries] of Object.entries(tools)) {
    manifest[group] = {};
    for (const [role, file] of Object.entries(entries)) {
      const canonicalText = (await readFile(file, "utf8"))
        .replaceAll("\r\n", "\n")
        .replaceAll("\r", "\n");
      manifest[group][role] = createHash("sha256").update(canonicalText, "utf8").digest("hex");
    }
  }
  return manifest;
}

async function activePlatform(filePath, platform) {
  try {
    const provenance = await readJson(filePath);
    const selected = provenance?.platforms?.[platform];
    if ([1, 2].includes(selected?.schemaVersion) && selected.platform === platform
      && Array.isArray(selected.components)) return selected;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return { schemaVersion: 1, platform, components: [] };
}

async function readJson(filePath) {
  return JSON.parse(await readFile(path.resolve(filePath), "utf8"));
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

async function runCli() {
  const platform = argument("--platform");
  const output = argument("--output");
  if (!platform || !output) {
    throw new Error("--platform and --output are required");
  }
  const desired = await createDesktopRuntimeComponentInputs({ platform, output });
  if (!desired.components.every(({ fingerprint, sourceIdentity }) =>
    SHA256.test(fingerprint) && SHA256.test(sourceIdentity))) {
    throw new Error("generated desktop Runtime component identity is invalid");
  }
  process.stdout.write(`${JSON.stringify({ platform, components: desired.components.length })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "component input generation failed"}\n`);
    process.exitCode = 1;
  });
}
