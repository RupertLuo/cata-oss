import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const WINDOWS_SIGNING_POLICY = "authenticode-signed";
const POWERSHELL_PREFIX = "resources/catalyst/runtime/powershell/7/";
const POWERSHELL_PUBLISHERS = new Map([
  ["pwsh.exe", "Microsoft Corporation"],
  ["createdump.exe", ".NET"],
]);

export function normalizeThumbprint(value) {
  const normalized = String(value ?? "").replace(/\s+/gu, "").toUpperCase();
  if (!/^[0-9A-F]{40}$/u.test(normalized)) {
    throw new Error("certificate thumbprint is invalid");
  }
  return normalized;
}

export function validateSigningProbe(report, expected, now = Date.now()) {
  if (report?.schemaVersion !== 1) {
    throw new Error("signing probe schema is invalid");
  }
  if (/\\ServiceProfiles\\/iu.test(report.userProfile ?? "")) {
    throw new Error("signing probe ran from a service profile");
  }
  if (!report.certificate?.hasPrivateKey) {
    throw new Error("signing certificate private key is unavailable");
  }
  if (
    normalizeThumbprint(report.certificate.thumbprint)
    !== normalizeThumbprint(expected.thumbprint)
  ) {
    throw new Error("signing certificate thumbprint does not match");
  }
  if (report.certificate.publisher !== expected.publisher) {
    throw new Error("signing certificate publisher does not match");
  }
  const expiration = Date.parse(report.certificate.notAfter);
  if (!Number.isFinite(expiration) || expiration - now < 14 * 86_400_000) {
    throw new Error("signing certificate expires within 14 days");
  }
  validateSignature(report.signature, expected, "probe executable");
  return report;
}

export function validateAuthenticodeReport(report, expected) {
  if (
    report?.schemaVersion !== 2
    || !Number.isFinite(Date.parse(report.generatedAt))
    || !Array.isArray(report.files)
    || report.files.length < 1
  ) {
    throw new Error("Authenticode report is invalid");
  }
  for (const file of report.files) {
    validateInventorySignature(file, expected);
  }
  return report;
}

function validateInventorySignature(signature, expected) {
  const relative = String(signature?.path ?? "").replaceAll("\\", "/");
  const privatePowerShell = relative.toLowerCase().startsWith(POWERSHELL_PREFIX);
  const requiredOwner = privatePowerShell ? "microsoft" : "catalyst";
  if (signature?.owner !== requiredOwner) {
    throw new Error(`${relative || "packaged file"} owner does not match signing policy`);
  }
  if (!privatePowerShell) {
    validateSignature(signature, expected, relative || "packaged file");
    return;
  }
  const executable = relative.slice(POWERSHELL_PREFIX.length).toLowerCase();
  const requiredPublisher = POWERSHELL_PUBLISHERS.get(executable);
  if (!requiredPublisher) {
    throw new Error(`PowerShell executable is not in the reviewed inventory: ${relative}`);
  }
  validateSignatureFields(signature, relative);
  normalizeThumbprint(signature.thumbprint);
  if (signature.publisher !== requiredPublisher) {
    throw new Error(`${relative} PowerShell publisher does not match`);
  }
}

function validateSignature(signature, expected, label) {
  validateSignatureFields(signature, label);
  if (
    normalizeThumbprint(signature.thumbprint)
    !== normalizeThumbprint(expected.thumbprint)
  ) {
    throw new Error(`${label} signer thumbprint does not match`);
  }
  if (signature.publisher !== expected.publisher) {
    throw new Error(`${label} publisher does not match`);
  }
}

function validateSignatureFields(signature, label) {
  if (signature?.status !== "Valid") {
    throw new Error(`${label} Authenticode status is not Valid`);
  }
  if (!signature.subject) {
    throw new Error(`${label} signer subject is missing`);
  }
  if (!signature.timestampSubject) {
    throw new Error(`${label} timestamp is missing`);
  }
  if (signature.digestAlgorithm?.toLowerCase() !== "sha256") {
    throw new Error(`${label} digest algorithm is not SHA-256`);
  }
}

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) {
    throw new Error(`${name} is required`);
  }
  return process.argv[index + 1];
}

async function runCli() {
  const kind = argument("--kind");
  const report = JSON.parse(await readFile(argument("--input"), "utf8"));
  const expected = {
    thumbprint: argument("--thumbprint"),
    publisher: argument("--publisher"),
  };
  if (kind === "probe") validateSigningProbe(report, expected);
  else if (kind === "inventory") validateAuthenticodeReport(report, expected);
  else throw new Error("--kind must be probe or inventory");
  process.stdout.write(`${JSON.stringify({ validated: true, kind })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
