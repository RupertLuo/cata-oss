#!/usr/bin/env node

import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function createDesktopRuntimeComponentMatrix({ plan, desired }) {
  if (plan?.schemaVersion !== 2 || desired?.schemaVersion !== 2
    || plan.platform !== desired.platform || !Array.isArray(plan.components)
    || !Array.isArray(desired.components)) {
    throw new Error("desktop Runtime component matrix inputs are invalid");
  }
  const identities = new Map(desired.components.map((component) => [component.name, component]));
  const include = plan.components.map((component) => {
    const desiredComponent = identities.get(component.name);
    if (!desiredComponent || desiredComponent.fingerprint !== component.fingerprint
      || !new Set(["reuse", "build"]).has(component.decision)) {
      throw new Error("desktop Runtime component matrix identity differs from its plan");
    }
    return {
      component: component.name,
      decision: component.decision,
      fingerprint: component.fingerprint,
      sourceIdentity: desiredComponent.sourceIdentity,
      runner: buildRunner(plan.platform),
    };
  });
  return { include };
}

function buildRunner(platform) {
  if (platform === "windows-x64") {
    return ["self-hosted", "Windows", "X64", "catalyst-signing"];
  }
  if (platform === "darwin-arm64") {
    return ["self-hosted", "macOS", "ARM64", "catalyst-signing"];
  }
  throw new Error("desktop Runtime component matrix platform is invalid");
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

async function runCli() {
  const root = argument("--plan-root");
  const githubOutput = argument("--github-output");
  if (!root || !githubOutput) throw new Error("--plan-root and --github-output are required");
  for (const [platform, outputName] of [
    ["windows-x64", "windows_matrix"],
    ["darwin-arm64", "macos_matrix"],
  ]) {
    const directory = path.resolve(root, platform);
    const [plan, desired] = await Promise.all([
      readFile(path.join(directory, "plan.json"), "utf8").then(JSON.parse),
      readFile(path.join(directory, "desired.json"), "utf8").then(JSON.parse),
    ]);
    const matrix = createDesktopRuntimeComponentMatrix({ plan, desired });
    await appendFile(githubOutput, `${outputName}=${JSON.stringify(matrix)}\n`, "utf8");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "matrix generation failed"}\n`);
    process.exitCode = 1;
  });
}
