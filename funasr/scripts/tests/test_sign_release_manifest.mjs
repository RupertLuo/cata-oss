import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("signer creates a verifiable Ed25519 signature document", async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "funasr-signing-test-"));
  try {
    const manifest = path.join(temporary, "manifest.json");
    const signaturePath = path.join(temporary, "manifest.sig.json");
    const bytes = Buffer.from('{"schema_version":1}\n', "utf8");
    await writeFile(manifest, bytes);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "scripts/sign-release-manifest.mjs"),
        "--manifest", manifest,
        "--signature-out", signaturePath,
        "--key-id", "test-key",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CATALYST_SKILL_SIGNING_PRIVATE_KEY: privateKey.export({
            type: "pkcs8",
            format: "pem",
          }),
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const document = JSON.parse(await readFile(signaturePath, "utf8"));
    assert.equal(document.keyId, "test-key");
    assert.equal(
      verify(null, bytes, publicKey, Buffer.from(document.signature, "base64url")),
      true,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
