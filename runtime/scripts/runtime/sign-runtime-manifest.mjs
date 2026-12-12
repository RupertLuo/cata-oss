#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";
import { createPrivateKey, sign, verify } from "node:crypto";

function args(argv) {
  const result = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index]?.startsWith("--") || argv[index + 1] === undefined) {
      throw new Error(`invalid argument near ${argv[index] ?? "<end>"}`);
    }
    result.set(argv[index], argv[index + 1]);
  }
  return result;
}

const options = args(process.argv.slice(2));
const manifestPath = options.get("--manifest");
const signaturePath = options.get("--signature-out");
const keyId = options.get("--key-id");
if (!manifestPath || !signaturePath || !keyId) {
  throw new Error("--manifest, --signature-out, and --key-id are required");
}
const pem =
  process.env.CATALYST_RUNTIME_SIGNING_PRIVATE_KEY ??
  process.env.CATALYST_SKILL_SIGNING_PRIVATE_KEY;
if (!pem?.trim()) {
  throw new Error("CATALYST_RUNTIME_SIGNING_PRIVATE_KEY is required");
}
const manifest = readFileSync(manifestPath);
const key = createPrivateKey(pem);
if (key.asymmetricKeyType !== "ed25519") {
  throw new Error("Runtime Release signing key must be Ed25519");
}
const signature = sign(null, manifest, key);
if (!verify(null, manifest, key, signature)) {
  throw new Error("Runtime Release signature self-check failed");
}
writeFileSync(
  signaturePath,
  `${JSON.stringify({ keyId, signature: signature.toString("base64url") }, null, 2)}\n`,
  "utf8",
);
