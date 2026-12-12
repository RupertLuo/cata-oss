import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  validateDesktopBundledRuntime,
} from "../../packaging/runtime/desktop-bundled-runtime.mjs";

const options = parseArguments(process.argv.slice(2));
const lock = JSON.parse(await readFile(path.resolve(options.lock), "utf8"));
if (lock.schemaVersion !== 1) throw new Error("Desktop bundled source lock is invalid.");

const validated = await validateDesktopBundledRuntime(path.resolve(options.root), {
  platform: options.platform,
  sourceCommit: lock.sourceCommit,
  codexRevision: lock.codexRevision,
  catalystPackageVersion: lock.catalystPackageVersion,
  privateSkillBundleFormat: lock.privateSkillBundleFormat,
  privateProtocolVersion: lock.privateProtocolVersion,
  protocolSchemaDigest: lock.protocolSchemaDigest,
});

process.stdout.write(`${JSON.stringify({
  platform: validated.manifest.platform,
  sourceCommit: validated.manifest.sourceCommit,
  manifestDigest: validated.manifestDigest,
  fileCount: validated.manifest.files.length,
})}\n`);

function parseArguments(arguments_) {
  const result = {};
  for (let index = 0; index < arguments_.length; index += 2) {
    const key = arguments_[index];
    const value = arguments_[index + 1];
    if (!key?.startsWith("--") || !value) throw new Error("Invalid arguments.");
    result[key.slice(2)] = value;
  }
  for (const required of ["root", "lock", "platform"]) {
    if (!result[required]) throw new Error(`Missing --${required}.`);
  }
  if (!["windows-x64", "darwin-arm64"].includes(result.platform)) {
    throw new Error("Unsupported bundled Runtime platform.");
  }
  return result;
}
