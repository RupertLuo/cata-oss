import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  canonicalTicketBytes,
  createInstallTicket,
  createInstallTicketRequest,
  verifyInstallTicket,
} from "./windows-install-ticket.mjs";

const repositoryTrustPath = fileURLToPath(new URL(
  "./windows-install-verifier-trust.json",
  import.meta.url,
));

function signingFixture() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicDer = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKeyBase64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    trust: {
      schemaVersion: 1,
      keyId: "desktop-update-v1",
      publicKeyBase64: publicDer.subarray(-32).toString("base64"),
    },
  };
}

function ticket(overrides = {}) {
  return {
    schemaVersion: 1,
    requestId: "019fdb91-89a8-7a35-895f-f1198d411234",
    installerPath: String.raw`D:\runner\_work\repo\repo\apps\desktop\out\Cata-0.1.29-x64-setup.exe`,
    installerSha256: "a".repeat(64),
    version: "0.1.29",
    thumbprint: "B".repeat(40),
    publisher: "Shanghai WiseToken Technology Co., Ltd.",
    sourceCommit: "c".repeat(40),
    verifierVersion: "1.1.0",
    issuedAt: "2026-08-07T14:00:00.000Z",
    expiresAt: "2026-08-07T14:20:00.000Z",
    ...overrides,
  };
}

test("ticket bytes are canonical and the pinned key verifies the exact fields", () => {
  const signing = signingFixture();
  const envelope = createInstallTicket({
    ticket: ticket(),
    ...signing,
  });

  assert.deepEqual(Object.keys(JSON.parse(canonicalTicketBytes(ticket()))), [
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
  ]);
  assert.equal(canonicalTicketBytes(ticket()).endsWith("\n"), true);
  assert.deepEqual(
    verifyInstallTicket(envelope, {
      trust: signing.trust,
      now: new Date("2026-08-07T14:05:00.000Z"),
    }),
    ticket(),
  );
});

test("ticket verification rejects tampering, unknown fields, stale tickets, and long lifetimes", () => {
  const signing = signingFixture();
  const envelope = createInstallTicket({ ticket: ticket(), ...signing });

  assert.throws(() => verifyInstallTicket({
    ...envelope,
    ticket: { ...envelope.ticket, version: "0.1.30" },
  }, { trust: signing.trust, now: new Date("2026-08-07T14:05:00.000Z") }), /signature/u);
  assert.throws(() => createInstallTicket({
    ticket: ticket({ command: "powershell" }),
    ...signing,
  }), /fields/u);
  assert.throws(() => verifyInstallTicket(envelope, {
    trust: signing.trust,
    now: new Date("2026-08-07T14:21:00.000Z"),
  }), /expired/u);
  assert.throws(() => createInstallTicket({
    ticket: ticket({ expiresAt: "2026-08-07T14:40:00.001Z" }),
    ...signing,
  }), /lifetime/u);
});

test("ticket signing rejects an unpinned key and malformed bounded fields", () => {
  const signing = signingFixture();
  const other = signingFixture();
  assert.throws(() => createInstallTicket({
    ticket: ticket(),
    privateKeyBase64: other.privateKeyBase64,
    trust: signing.trust,
  }), /pinned/u);

  for (const invalid of [
    { requestId: "../request" },
    { installerSha256: "a".repeat(63) },
    { thumbprint: "b".repeat(39) },
    { version: "v0.1.29" },
    { sourceCommit: "g".repeat(40) },
    { publisher: "" },
    { verifierVersion: "latest" },
  ]) {
    assert.throws(() => createInstallTicket({
      ticket: ticket(invalid),
      ...signing,
    }), /invalid/u);
  }
});

test("repository install verifier trust matches the ticket CLI contract", async () => {
  const trust = JSON.parse(await readFile(repositoryTrustPath, "utf8"));
  assert.deepEqual(Object.keys(trust).sort(), [
    "keyId",
    "publicKeyBase64",
    "schemaVersion",
  ]);
  assert.equal(trust.schemaVersion, 1);
  assert.equal(typeof trust.keyId, "string");
  assert.notEqual(trust.keyId.length, 0);
  assert.equal(Buffer.from(trust.publicKeyBase64, "base64").length, 32);

  const signing = signingFixture();
  assert.throws(() => createInstallTicket({
    ticket: ticket(),
    privateKeyBase64: signing.privateKeyBase64,
    trust,
  }), /does not match the pinned trust root/u);
});

test("request creation binds the real installer bytes and a bounded time window", async () => {
  const signing = signingFixture();
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-ticket-"));
  const installerPath = path.join(root, "Cata-0.1.29-x64-setup.exe");
  await writeFile(installerPath, "installer");
  const envelope = await createInstallTicketRequest({
    installerPath,
    version: "0.1.29",
    thumbprint: "B".repeat(40),
    publisher: "Shanghai WiseToken Technology Co., Ltd.",
    sourceCommit: "c".repeat(40),
    requestId: "019fdb91-89a8-7a35-895f-f1198d411234",
    now: new Date("2026-08-07T14:00:00.000Z"),
    ...signing,
  });
  assert.equal(
    envelope.ticket.installerSha256,
    createHash("sha256").update("installer").digest("hex"),
  );
  assert.equal(envelope.ticket.issuedAt, "2026-08-07T14:00:00.000Z");
  assert.equal(envelope.ticket.expiresAt, "2026-08-07T14:40:00.000Z");
  assert.equal(envelope.ticket.verifierVersion, "1.1.0");
});

test("CLI writes one atomic request without exposing the signing key", async () => {
  const signing = signingFixture();
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-ticket-cli-"));
  const installerPath = path.join(root, "Cata-0.1.29-x64-setup.exe");
  const requestRoot = path.join(root, "requests");
  const trustPath = path.join(root, "trust.json");
  await mkdir(requestRoot);
  await writeFile(installerPath, "installer");
  await writeFile(trustPath, JSON.stringify(signing.trust));
  const modulePath = fileURLToPath(new URL(
    "./windows-install-ticket.mjs",
    import.meta.url,
  ));
  const result = spawnSync(process.execPath, [
    modulePath,
    "--create",
    "--installer", installerPath,
    "--version", "0.1.29",
    "--thumbprint", "B".repeat(40),
    "--publisher", "Shanghai WiseToken Technology Co., Ltd.",
    "--source-commit", "c".repeat(40),
    "--trust", trustPath,
    "--request-root", requestRoot,
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      CATALYST_WINDOWS_INSTALL_VERIFIER_PRIVATE_KEY_BASE64: signing.privateKeyBase64,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const requestId = result.stdout.trim();
  assert.match(requestId, /^[0-9a-f-]{36}$/u);
  assert.equal(result.stdout.includes(signing.privateKeyBase64), false);
  const envelope = JSON.parse(await readFile(path.join(requestRoot, `${requestId}.json`), "utf8"));
  assert.equal(envelope.ticket.requestId, requestId);
  assert.equal(envelope.ticket.installerSha256, createHash("sha256").update("installer").digest("hex"));
});
