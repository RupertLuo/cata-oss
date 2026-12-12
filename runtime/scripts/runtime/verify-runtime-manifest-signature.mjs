#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { createPublicKey, verify } from "node:crypto";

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
const signaturePath = options.get("--signature");
const publicKeyPath = options.get("--public-key");
const keyId = options.get("--key-id");
if (!manifestPath || !signaturePath || !publicKeyPath || !keyId) {
  throw new Error("runtime signature verification arguments are incomplete");
}
const document = JSON.parse(readFileSync(signaturePath, "utf8"));
if (document.keyId !== keyId) {
  throw new Error("Runtime Release signature key ID is not trusted");
}
const publicKey = createPublicKey(readFileSync(publicKeyPath, "utf8"));
if (publicKey.asymmetricKeyType !== "ed25519") {
  throw new Error("Runtime Release verification key must be Ed25519");
}
const valid = verify(
  null,
  readFileSync(manifestPath),
  publicKey,
  Buffer.from(document.signature, "base64url"),
);
if (!valid) throw new Error("Runtime Release signature is invalid");
