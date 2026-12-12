#!/usr/bin/env node

import { createPrivateKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

function readArguments(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith("--") || value === undefined) {
      throw new Error(`invalid argument near ${name ?? "<end>"}`);
    }
    values.set(name, value);
  }
  return values;
}

const args = readArguments(process.argv.slice(2));
const manifestPath = args.get("--manifest");
const signaturePath = args.get("--signature-out");
const keyId = args.get("--key-id");
if (!manifestPath || !signaturePath || !keyId?.trim()) {
  throw new Error("--manifest, --signature-out, and --key-id are required");
}

const privateKeyPem = process.env.CATALYST_SKILL_SIGNING_PRIVATE_KEY;
if (!privateKeyPem?.trim()) {
  throw new Error("CATALYST_SKILL_SIGNING_PRIVATE_KEY is required");
}
const manifest = readFileSync(manifestPath);
const privateKey = createPrivateKey(privateKeyPem);
if (privateKey.asymmetricKeyType !== "ed25519") {
  throw new Error("release signing key must be Ed25519");
}
const signature = sign(null, manifest, privateKey);
if (!verify(null, manifest, privateKey, signature)) {
  throw new Error("release signature self-check failed");
}
writeFileSync(
  signaturePath,
  `${JSON.stringify({ keyId, signature: signature.toString("base64url") }, null, 2)}\n`,
  { encoding: "utf8", mode: 0o644 },
);
