import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  loadWindowsElectronRecoveryContract,
  stageWindowsFfmpegBackup,
  verifyWindowsFfmpegPair,
} from "./windows-ffmpeg-recovery.mjs";

test("recovery contract pins the official Electron 43.1.0 ffmpeg identity", async () => {
  const contract = await loadWindowsElectronRecoveryContract();
  assert.deepEqual(contract.files["ffmpeg.dll"], {
    length: 3_067_904,
    sha256: "8b7cbc841fd42443cfa4011badb5cf6b9fb41a7a2c277ccbf8e0c321ae44af37",
  });
});

test("staging refuses bytes that do not match the pinned recovery identity", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-ffmpeg-stage-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "ffmpeg.dll"), "forged");
  await assert.rejects(stageWindowsFfmpegBackup(root), /invalid/u);
  await assert.rejects(readFile(path.join(root, "ffmpeg.dll.bak")), {
    code: "ENOENT",
  });
});

test("pair verification rejects a missing or modified backup", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-ffmpeg-pair-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(verifyWindowsFfmpegPair(root));
});
