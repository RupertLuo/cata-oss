#!/usr/bin/env node

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_CREDENTIAL_ENV_NAMES = Object.freeze([
  "CATALYST_RELEASE_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
]);

export function withoutReleaseCredentials(environment = process.env) {
  const sanitized = { ...environment };
  for (const name of RELEASE_CREDENTIAL_ENV_NAMES) delete sanitized[name];
  return sanitized;
}

export function clearReleaseCredentials(environment = process.env) {
  for (const name of RELEASE_CREDENTIAL_ENV_NAMES) delete environment[name];
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command) throw new Error("A command is required.");
  const windowsCommandShim =
    process.platform === "win32" && path.extname(command) === "";
  await new Promise((resolve, reject) => {
    const child = spawn(
      command,
      windowsCommandShim ? args.map(quoteWindowsCommandArgument) : args,
      {
      env: withoutReleaseCredentials(),
      shell: windowsCommandShim,
      stdio: "inherit",
      windowsHide: true,
      },
    );
    child.once("error", reject);
    child.once("exit", (status, signal) => {
      if (signal) reject(new Error(`${path.basename(command)} terminated by ${signal}.`));
      else if (status === 0) resolve();
      else reject(new Error(`${path.basename(command)} failed with exit code ${status ?? 1}.`));
    });
  });
}

function quoteWindowsCommandArgument(value) {
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("Windows command arguments cannot contain control characters.");
  }
  return `"${value.replaceAll('"', '""')}"`;
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  await main();
}
