#!/usr/bin/env node

import { createHash } from "node:crypto";
import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { writeWindowsBuildProvenance } from "../../../release/desktop/write-windows-build-provenance.mjs";

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`missing ${name}`);
  return process.argv[index + 1];
}

const root = path.resolve(argument("--root"));
const workbenchCommit = argument("--workbench-commit");
const codexCommit = argument("--codex-commit");
const occurredAtFirst = argument("--occurred-at-first");
const occurredAtSecond = argument("--occurred-at-second");
const outputRoot = path.join(root, "release");
const unpackedRoot = path.join(outputRoot, "win-unpacked");
const installationRoot = path.join(root, "Program Files", "Catalyst");
const setup = path.join(outputRoot, "Cata-0.1.45-x64-setup.exe");
const sqlitePath = path.join(root, "usage.sqlite3");
await mkdir(path.join(unpackedRoot, "resources", "catalyst", "bin"), {
  recursive: true,
});
const pe = Buffer.alloc(128, 0);
pe.write("MZ", 0, "ascii");
pe.writeUInt32LE(64, 0x3c);
pe.write("PE\0\0", 64, "binary");
await writeFile(setup, pe);
await writeFile(`${setup}.blockmap`, "blockmap");
await writeFile(path.join(outputRoot, "latest.yml"), "version: 0.1.45\n");
await writeFile(path.join(unpackedRoot, "Cata.exe"), pe);
await writeFile(path.join(unpackedRoot, "Cata Launcher.exe"), pe);
await writeFile(path.join(unpackedRoot, "Cata Process Supervisor.exe"), pe);
const ffmpegBytes = Buffer.from("signed-electron-ffmpeg-fixture");
await writeFile(path.join(unpackedRoot, "ffmpeg.dll"), ffmpegBytes);
await writeFile(path.join(unpackedRoot, "ffmpeg.dll.bak"), ffmpegBytes);
await writeFile(
  path.join(unpackedRoot, "resources", "app.asar"),
  "fixture-asar",
);
await writeFile(
  path.join(unpackedRoot, "resources", "catalyst", "active.json"),
  JSON.stringify({
    schemaVersion: 4,
    platform: "windows-x64",
    bundled: {
      sourceCommit: codexCommit,
      codexRevision: "e".repeat(40),
      paths: {
        core: "bin/catalyst-core-service.exe",
        appServer: "bin/catalyst-app-server.exe",
      },
    },
    external: { lockDigest: "a".repeat(64) },
  }),
);
await writeFile(
  path.join(
    unpackedRoot,
    "resources",
    "catalyst",
    "bin",
    "catalyst-core-service.exe",
  ),
  pe,
);
await writeFile(
  path.join(
    unpackedRoot,
    "resources",
    "catalyst",
    "bin",
    "catalyst-app-server.exe",
  ),
  pe,
);
await mkdir(
  path.join(
    unpackedRoot,
    "resources",
    "catalyst",
    "runtime",
    "powershell",
    "7",
  ),
  { recursive: true },
);
await writeFile(
  path.join(
    unpackedRoot,
    "resources",
    "catalyst",
    "runtime",
    "powershell",
    "7",
    "pwsh.exe",
  ),
  pe,
);
const authenticodeReport = {
  schemaVersion: 2,
  generatedAt: new Date().toISOString(),
  files: [
    "Cata.exe",
    "Cata Launcher.exe",
    "Cata Process Supervisor.exe",
  ].map((filePath) => ({
    path: filePath,
    owner: "catalyst",
    status: "Valid",
    thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
    publisher: "Shanghai WiseToken Technology Co., Ltd.",
    subject: "CN=WiseToken",
    timestampSubject: "CN=Sectigo",
    digestAlgorithm: "sha256",
  })),
};
await writeFile(
  path.join(outputRoot, "windows-authenticode-report.json"),
  JSON.stringify(authenticodeReport),
);
await writeWindowsBuildProvenance({
  tag: "desktop-v0.1.45",
  authenticodeReport,
  signingPublisher: "Shanghai WiseToken Technology Co., Ltd.",
  signingThumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
  outputRoot,
  unpackedRoot,
  commit: workbenchCommit,
  runtimeSourceCommit: codexCommit,
  codexRevision: "e".repeat(40),
  runtimeLockDigest: "a".repeat(64),
  signingProbe: {
    schemaVersion: 1,
    generatedAt: new Date(Date.now() - 60_000).toISOString(),
    certificate: {
      hasPrivateKey: true,
      thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
      publisher: "Shanghai WiseToken Technology Co., Ltd.",
      notAfter: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    },
    signature: {
      status: "Valid",
      thumbprint: "DC075A1578C906AA1AA8B8D29464FECC76859727",
      publisher: "Shanghai WiseToken Technology Co., Ltd.",
      timestampSubject: "CN=Sectigo",
      digestAlgorithm: "sha256",
    },
  },
  ffmpegRecoveryIdentity: {
    length: ffmpegBytes.length,
    sha256: createHash("sha256").update(ffmpegBytes).digest("hex"),
  },
});
await cp(unpackedRoot, installationRoot, { recursive: true });
const database = new DatabaseSync(sqlitePath);
try {
  database.exec(`CREATE TABLE usage_events (
    occurred_at TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    cached_input_tokens INTEGER NOT NULL,
    uncached_input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    reasoning_output_tokens INTEGER NOT NULL
  )`);
  const insert = database.prepare(`INSERT INTO usage_events (
    occurred_at, input_tokens, cached_input_tokens, uncached_input_tokens,
    output_tokens, reasoning_output_tokens
  ) VALUES (?, ?, ?, ?, ?, ?)`);
  insert.run(occurredAtFirst, 100, 40, 60, 30, 10);
  insert.run(occurredAtSecond, 50, 0, 50, 20, 0);
} finally {
  database.close();
}
process.stdout.write(
  `${JSON.stringify({ outputRoot, installationRoot, installer: setup, sqlitePath })}\n`,
);
