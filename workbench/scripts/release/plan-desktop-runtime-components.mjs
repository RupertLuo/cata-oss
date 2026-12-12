#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { planDesktopRuntimeComponents } from "./desktop-runtime-component-plan.mjs";

export async function buildDesktopRuntimeComponentPlan({ platform, desiredPath, activeLockPath }) {
  const desired = await readJson(desiredPath);
  const activeLock = activeLockPath ? await readJson(activeLockPath) : null;
  return planDesktopRuntimeComponents({ platform, desired, activeLock });
}

async function readJson(file) {
  const text = await readFile(path.resolve(file), "utf8");
  return JSON.parse(text);
}

function argumentsFrom(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!new Set(["--platform", "--desired", "--active-lock"]).has(name) || !value) {
      throw new Error("--platform and --desired are required; --active-lock is optional");
    }
    result[name.slice(2)] = value;
  }
  if (!result.platform || !result.desired) {
    throw new Error("--platform and --desired are required; --active-lock is optional");
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = argumentsFrom(process.argv.slice(2));
    const plan = await buildDesktopRuntimeComponentPlan({
      platform: options.platform,
      desiredPath: options.desired,
      activeLockPath: options["active-lock"] ?? null,
    });
    process.stdout.write(`${JSON.stringify(plan)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "component planning failed"}\n`);
    process.exitCode = 1;
  }
}
