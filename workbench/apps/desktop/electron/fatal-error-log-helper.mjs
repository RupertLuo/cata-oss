// Boundary: detached fatal-only persistence helper; accepts one sanitized allowlisted scalar record.

import path from "node:path";

import {
  openErrorLog,
  reportDiagnosticSinkFailure,
  validateDiagnosticRecordInput,
} from "./error-log.mjs";

const [dataRoot, encodedRecord] = process.argv.slice(2);
let exitCode = 1;
try {
  if (typeof dataRoot !== "string" || !path.isAbsolute(dataRoot) || !encodedRecord) {
    throw new Error("Invalid fatal diagnostic helper input.");
  }
  const record = JSON.parse(Buffer.from(encodedRecord, "base64url").toString("utf8"));
  validateDiagnosticRecordInput(record);
  const writer = openErrorLog(dataRoot);
  if (!writer.write(record)) throw new Error("Fatal diagnostic was not accepted.");
  const result = await writer.close();
  if (result.accepted !== 1 || result.persisted !== 1 || result.dropped !== 0) {
    throw new Error("Fatal diagnostic was not persisted.");
  }
  exitCode = 0;
} catch {
  reportDiagnosticSinkFailure("fatal.helper");
  exitCode = 1;
}
process.exitCode = exitCode;
