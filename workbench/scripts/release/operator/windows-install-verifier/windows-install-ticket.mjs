import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, realpath, rename } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TICKET_FIELDS = [
  "expiresAt",
  "installerPath",
  "installerSha256",
  "issuedAt",
  "publisher",
  "requestId",
  "schemaVersion",
  "sourceCommit",
  "thumbprint",
  "verifierVersion",
  "version",
];
const ENVELOPE_FIELDS = ["schemaVersion", "signature", "ticket"];
const TRUST_FIELDS = ["keyId", "publicKeyBase64", "schemaVersion"];
export const INSTALL_TICKET_TTL_MS = 2_400_000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1_000;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
export const INSTALL_VERIFIER_VERSION = "1.1.0";

function exactFields(value, fields, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join("\0") !== [...fields].sort().join("\0")) {
    throw new Error(`${label} has invalid fields`);
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => [key, canonical(child)]));
}

export function canonicalTicketBytes(ticket) {
  return `${JSON.stringify(canonical(ticket))}\n`;
}

function validIsoTimestamp(value) {
  if (typeof value !== "string") return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString() === value;
}

function validateTrust(trust) {
  exactFields(trust, TRUST_FIELDS, "install ticket trust");
  const key = Buffer.from(trust.publicKeyBase64 ?? "", "base64");
  if (trust.schemaVersion !== 1
    || !/^[A-Za-z0-9._-]{1,255}$/u.test(trust.keyId ?? "")
    || key.length !== 32) {
    throw new Error("install ticket trust is invalid");
  }
  return key;
}

function validateTicket(ticket) {
  exactFields(ticket, TICKET_FIELDS, "install ticket");
  if (ticket.schemaVersion !== 1
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
      .test(ticket.requestId ?? "")
    || typeof ticket.installerPath !== "string"
    || ticket.installerPath.length > 1_024
    || !path.win32.isAbsolute(ticket.installerPath)
    || ticket.installerPath.includes("\0")
    || !/^[0-9a-f]{64}$/u.test(ticket.installerSha256 ?? "")
    || !/^\d+\.\d+\.\d+$/u.test(ticket.version ?? "")
    || !/^[0-9A-F]{40}$/u.test(ticket.thumbprint ?? "")
    || typeof ticket.publisher !== "string"
    || ticket.publisher.length < 1
    || ticket.publisher.length > 255
    || !/^[0-9a-f]{40}$/u.test(ticket.sourceCommit ?? "")
    || !/^\d+\.\d+\.\d+$/u.test(ticket.verifierVersion ?? "")
    || !validIsoTimestamp(ticket.issuedAt)
    || !validIsoTimestamp(ticket.expiresAt)) {
    throw new Error("install ticket is invalid");
  }
  const issued = Date.parse(ticket.issuedAt);
  const expires = Date.parse(ticket.expiresAt);
  if (expires <= issued || expires - issued > INSTALL_TICKET_TTL_MS) {
    throw new Error("install ticket lifetime is invalid");
  }
  return ticket;
}

function publicKeyFromTrust(trust) {
  const raw = validateTrust(trust);
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

export function createInstallTicket({ ticket, privateKeyBase64, trust }) {
  validateTicket(ticket);
  const publicKey = publicKeyFromTrust(trust);
  let privateKey;
  try {
    privateKey = createPrivateKey({
      key: Buffer.from(privateKeyBase64 ?? "", "base64"),
      format: "der",
      type: "pkcs8",
    });
  } catch {
    throw new Error("install ticket private key is invalid");
  }
  if (privateKey.asymmetricKeyType !== "ed25519"
    || !createPublicKey(privateKey).equals(publicKey)) {
    throw new Error("install ticket private key does not match the pinned trust root");
  }
  return {
    schemaVersion: 1,
    ticket: { ...ticket },
    signature: sign(null, Buffer.from(canonicalTicketBytes(ticket)), privateKey).toString("base64"),
  };
}

function fileSha256(file) {
  return new Promise((resolve, reject) => {
    const digest = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(digest.digest("hex")));
  });
}

export async function createInstallTicketRequest({
  installerPath,
  version,
  thumbprint,
  publisher,
  sourceCommit,
  verifierVersion = INSTALL_VERIFIER_VERSION,
  privateKeyBase64,
  trust,
  requestId = randomUUID(),
  now = new Date(),
}) {
  const resolvedInstaller = await realpath(installerPath);
  const issuedAt = new Date(now);
  const expiresAt = new Date(issuedAt.valueOf() + INSTALL_TICKET_TTL_MS);
  return createInstallTicket({
    privateKeyBase64,
    trust,
    ticket: {
      schemaVersion: 1,
      requestId,
      installerPath: resolvedInstaller,
      installerSha256: await fileSha256(resolvedInstaller),
      version,
      thumbprint,
      publisher,
      sourceCommit,
      verifierVersion,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    },
  });
}

export function verifyInstallTicket(envelope, { trust, now = new Date() }) {
  exactFields(envelope, ENVELOPE_FIELDS, "install ticket envelope");
  if (envelope.schemaVersion !== 1) throw new Error("install ticket envelope is invalid");
  const ticket = validateTicket(envelope.ticket);
  const signature = Buffer.from(envelope.signature ?? "", "base64");
  if (signature.length !== 64 || !verify(
    null,
    Buffer.from(canonicalTicketBytes(ticket)),
    publicKeyFromTrust(trust),
    signature,
  )) {
    throw new Error("install ticket signature is invalid");
  }
  const current = now.valueOf();
  if (!Number.isFinite(current)
    || current > Date.parse(ticket.expiresAt)
    || current + MAX_CLOCK_SKEW_MS < Date.parse(ticket.issuedAt)) {
    throw new Error("install ticket is expired or not yet valid");
  }
  return { ...ticket };
}

function cliArgument(name) {
  const indexes = process.argv
    .map((value, index) => value === name ? index : -1)
    .filter((index) => index >= 0);
  if (indexes.length !== 1 || !process.argv[indexes[0] + 1]) {
    throw new Error(`${name} is required exactly once`);
  }
  return process.argv[indexes[0] + 1];
}

async function runCli() {
  if (process.argv[2] !== "--create") {
    throw new Error("usage: windows-install-ticket.mjs --create <fixed arguments>");
  }
  const requestRoot = await realpath(cliArgument("--request-root"));
  const trust = JSON.parse(await readFile(cliArgument("--trust"), "utf8"));
  const envelope = await createInstallTicketRequest({
    installerPath: cliArgument("--installer"),
    version: cliArgument("--version"),
    thumbprint: cliArgument("--thumbprint"),
    publisher: cliArgument("--publisher"),
    sourceCommit: cliArgument("--source-commit"),
    privateKeyBase64: process.env.CATALYST_WINDOWS_INSTALL_VERIFIER_PRIVATE_KEY_BASE64,
    trust,
  });
  const destination = path.join(requestRoot, `${envelope.ticket.requestId}.json`);
  const temporary = `${destination}.${process.pid}.tmp`;
  const handle = await open(temporary, "wx");
  try {
    await handle.writeFile(`${JSON.stringify(envelope)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, destination);
  process.stdout.write(`${envelope.ticket.requestId}\n`);
}

if (process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
