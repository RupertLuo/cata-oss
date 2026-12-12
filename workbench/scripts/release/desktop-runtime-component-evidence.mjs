import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function prepareDataOnlyRuntimeComponentEvidence({
  object,
  evidenceRoot,
  python = process.platform === "win32" ? "python" : "python3",
}) {
  if (object?.name !== "funasr" || !path.isAbsolute(object?.filePath ?? "")) {
    throw new Error("Data-only desktop Runtime component is invalid");
  }
  await mkdir(evidenceRoot, { recursive: true });
  const output = path.join(evidenceRoot, "data-only-report.json");
  await execFileAsync(python, [
    path.join(path.dirname(fileURLToPath(import.meta.url)), "verify-data-only-runtime-component.py"),
    "--archive", object.filePath,
    "--platform", object.platform,
    "--component", object.name,
    "--content-id", object.contentId,
    "--archive-sha256", object.sha256,
    "--output", output,
  ]);
  const evidence = JSON.parse(await readFile(output, "utf8"));
  if (!exact(evidence, [
    "schemaVersion", "platform", "component", "contentId", "archiveSha256", "fileCount",
    "unpackedLength", "kind", "verified",
  ]) || evidence.schemaVersion !== 1 || evidence.kind !== "data-only" || evidence.verified !== true
    || evidence.platform !== object.platform || evidence.component !== object.name
    || evidence.contentId !== object.contentId || evidence.archiveSha256 !== object.sha256
    || evidence.fileCount !== object.fileCount || evidence.unpackedLength !== object.unpackedLength) {
    throw new Error("Data-only desktop Runtime evidence is invalid");
  }
  return evidence;
}

function exact(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}
