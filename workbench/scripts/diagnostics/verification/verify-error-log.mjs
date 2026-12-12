// Narrow local verification harness: controlled fake records pass through the production sink.

import path from "node:path";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { openErrorLog } from "../../../apps/desktop/electron/error-log.mjs";

export async function writeVerificationRecords(dataRoot) {
  if (typeof dataRoot !== "string" || !path.isAbsolute(dataRoot)) {
    throw new TypeError("The verification data root must be one absolute path.");
  }
  const writer = openErrorLog(dataRoot);
  let closeResult;
  try {
    if (!writer.write({
      level: "error",
      source: "runtime",
      operation: "account.login",
      code: "INVALID_CREDENTIALS",
      message: "password=hunter2",
      action: "Authorization: Bearer secret-token",
      diagnostic: {
        rawCode: "INVALID_CREDENTIALS",
        rawMessage: "secret=must-never-cross",
        rawAction: "Authorization: Bearer secret-token",
      },
    })) throw new Error("The diagnostic sink queue was full.");
    if (!writer.write({
      level: "error",
      source: "local-core",
      operation: "artifact.open",
      code: "artifact_not_found",
      message: "The requested artifact could not be opened.",
      action: "Check that the artifact still exists and retry.",
    })) throw new Error("The diagnostic sink queue was full.");
    if (!writer.write({
      level: "warn",
      source: "renderer",
      operation: "preferences.persist",
      code: "preference_write_failed",
      message: "The local preference could not be persisted.",
      action: "The authoritative workflow is unchanged.",
    })) throw new Error("The diagnostic sink queue was full.");
  } finally {
    closeResult = await writer.close();
  }

  const expected = new Set([
    "account.login\u0000INVALID_CREDENTIALS",
    "artifact.open\u0000artifact_not_found",
    "preferences.persist\u0000preference_write_failed",
  ]);
  const records = [];
  for (const candidate of [`${writer.path}.1`, writer.path]) {
    let contents;
    try {
      contents = await readFile(candidate, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const line of contents.split("\n")) {
      if (line !== "") records.push(JSON.parse(line));
    }
  }
  const present = new Set(records.map(({ operation, code }) => `${operation}\u0000${code}`));
  const serialized = JSON.stringify(records);
  if (closeResult.accepted !== 3
    || closeResult.persisted !== 3
    || closeResult.dropped !== 0
    || ![...expected].every((key) => present.has(key))
    || /hunter2|secret-token|must-never-cross/u.test(serialized)) {
    throw new Error("Controlled diagnostic verification did not persist all records safely.");
  }
  return writer.path;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  if (process.argv.length !== 3 || !path.isAbsolute(process.argv[2])) {
    console.error(
      "Usage: node scripts/diagnostics/verification/verify-error-log.mjs <absolute-data-root>",
    );
    process.exitCode = 2;
  } else {
    try {
      const logPath = await writeVerificationRecords(process.argv[2]);
      console.log(`Wrote controlled sanitized diagnostics to ${logPath}`);
    } catch (error) {
      console.error("The controlled diagnostic verification failed.", error);
      process.exitCode = 1;
    }
  }
}
