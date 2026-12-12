import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  desktopRuntimeLockDigest,
  desktopRuntimeLockDigestVariants,
} from "../release/desktop-runtime-lock-digest.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("Desktop Runtime lock digest is stable across LF and CRLF checkouts", () => {
  const lf = Buffer.from('{\n  "schemaVersion": 3,\n  "active": true\n}\n');
  const crlf = Buffer.from(lf.toString("utf8").replaceAll("\n", "\r\n"));

  assert.equal(desktopRuntimeLockDigest(lf), desktopRuntimeLockDigest(crlf));
  assert.deepEqual(desktopRuntimeLockDigestVariants(lf), new Set([
    sha256(lf),
    sha256(crlf),
  ]));
  assert.deepEqual(desktopRuntimeLockDigestVariants(crlf), new Set([
    sha256(lf),
    sha256(crlf),
  ]));
});
