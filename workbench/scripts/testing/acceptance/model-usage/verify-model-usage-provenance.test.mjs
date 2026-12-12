import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { verifyNativeProvenance } from "./verify-model-usage-provenance.mjs";
import { writeWindowsBuildProvenance } from "../../../release/desktop/write-windows-build-provenance.mjs";

const workbenchCommit = "c".repeat(40);
const codexCommit = "d".repeat(40);
const thumbprint = "A".repeat(40);
const publisher = "Catalyst Test Publisher";
const version = JSON.parse(
  await readFile(
    new URL("../../../../apps/desktop/package.json", import.meta.url),
    "utf8",
  ),
).version;

const installedPaths = [
  "Cata.exe",
  "Cata Launcher.exe",
  "Cata Process Supervisor.exe",
  "ffmpeg.dll",
  "ffmpeg.dll.bak",
  "resources/app.asar",
  "resources/catalyst/active.json",
  "resources/catalyst/bin/catalyst-core-service.exe",
  "resources/catalyst/bin/catalyst-app-server.exe",
  "resources/catalyst/runtime/powershell/7/pwsh.exe",
];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function portableExecutable() {
  const bytes = Buffer.alloc(128, 0);
  bytes.write("MZ", 0, "ascii");
  bytes.writeUInt32LE(64, 0x3c);
  bytes.write("PE\0\0", 64, "binary");
  return bytes;
}

async function descriptor(filePath) {
  return {
    path: filePath,
    sha256: sha256(await readFile(filePath)),
  };
}

async function fixture(t) {
  const root = await mkdtemp(
    path.join(tmpdir(), "catalyst-native-provenance-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const installationRoot = path.join(root, "Program Files", "Catalyst");
  const executable = portableExecutable();
  const ffmpegBytes = Buffer.from("signed-electron-ffmpeg-fixture");
  for (const relative of installedPaths) {
    const target = path.join(installationRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    const bytes =
      relative === "resources/catalyst/active.json"
        ? Buffer.from(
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
              external: { lockDigest: "f".repeat(64) },
            }),
          )
        : relative.endsWith(".exe")
          ? executable
          : relative === "ffmpeg.dll" || relative === "ffmpeg.dll.bak"
            ? ffmpegBytes
            : Buffer.from(relative);
    await writeFile(target, bytes);
  }

  const installer = path.join(root, "Catalyst-setup.exe");
  await writeFile(installer, executable);
  const authenticodeReport = path.join(
    root,
    "windows-authenticode-report.json",
  );
  const authenticode = {
    schemaVersion: 2,
    generatedAt: "2026-08-14T04:01:00.000Z",
    files: installedPaths.slice(0, 3).map((filePath) => ({
      path: filePath,
      owner: "catalyst",
      status: "Valid",
      thumbprint,
      publisher,
      subject: `CN=${publisher}`,
      timestampSubject: "Catalyst Test Timestamp",
      digestAlgorithm: "sha256",
    })),
  };
  await writeFile(authenticodeReport, JSON.stringify(authenticode));
  const { output: buildProvenance } = await writeWindowsBuildProvenance({
    tag: `desktop-v${version}`,
    authenticodeReport: authenticode,
    signingPublisher: publisher,
    signingThumbprint: thumbprint,
    outputRoot: root,
    unpackedRoot: installationRoot,
    commit: workbenchCommit,
    runtimeSourceCommit: codexCommit,
    codexRevision: "e".repeat(40),
    runtimeLockDigest: "f".repeat(64),
    signingProbe: {
      schemaVersion: 1,
      generatedAt: "2026-08-14T04:00:00.000Z",
      certificate: {
        hasPrivateKey: true,
        thumbprint,
        publisher,
        notAfter: "2027-08-14T04:00:00.000Z",
      },
      signature: {
        status: "Valid",
        thumbprint,
        publisher,
        timestampSubject: "Catalyst Test Timestamp",
        digestAlgorithm: "sha256",
      },
    },
    ffmpegRecoveryIdentity: {
      length: ffmpegBytes.length,
      sha256: sha256(ffmpegBytes),
    },
  });
  const evidencePath = path.join(root, "evidence.json");
  await writeFile(
    evidencePath,
    JSON.stringify({
      artifacts: {
        installer: await descriptor(installer),
        authenticode_report: await descriptor(authenticodeReport),
        build_provenance: await descriptor(buildProvenance),
        installation_root: installationRoot,
      },
    }),
  );
  return {
    authenticodeReport,
    buildProvenance,
    evidencePath,
    installationRoot,
  };
}

test("real writer output round-trips through native verification and binds the supervisor bytes", async (t) => {
  const valid = await fixture(t);
  await assert.doesNotReject(
    verifyNativeProvenance({
      evidencePath: valid.evidencePath,
      workbenchCommit,
      codexCommit,
    }),
  );

  await writeFile(
    path.join(valid.installationRoot, "Cata Process Supervisor.exe"),
    portableExecutable().fill(1, 80),
  );
  await assert.rejects(
    verifyNativeProvenance({
      evidencePath: valid.evidencePath,
      workbenchCommit,
      codexCommit,
    }),
    /installed file does not match signed provenance: Cata Process Supervisor\.exe/u,
  );
});

test("native provenance rejects a missing process supervisor artifact", async (t) => {
  for (const evidenceName of ["authenticodeReport", "buildProvenance"]) {
    await t.test(evidenceName, async (subtest) => {
      const candidate = await fixture(subtest);
      const filePath = candidate[evidenceName];
      const document = JSON.parse(await readFile(filePath, "utf8"));
      document.files = document.files.filter(
        ({ path: relative }) => relative !== "Cata Process Supervisor.exe",
      );
      await writeFile(filePath, JSON.stringify(document));
      const evidence = JSON.parse(
        await readFile(candidate.evidencePath, "utf8"),
      );
      const descriptorName =
        evidenceName === "authenticodeReport"
          ? "authenticode_report"
          : "build_provenance";
      evidence.artifacts[descriptorName] = await descriptor(filePath);
      await writeFile(candidate.evidencePath, JSON.stringify(evidence));
      await assert.rejects(
        verifyNativeProvenance({
          evidencePath: candidate.evidencePath,
          workbenchCommit,
          codexCommit,
        }),
        /Process Supervisor|build provenance/u,
      );
    });
  }
});

test("native provenance rejects a mismatched ffmpeg recovery pair", async (t) => {
  const candidate = await fixture(t);
  const backup = path.join(candidate.installationRoot, "ffmpeg.dll.bak");
  const bytes = Buffer.from("different-signed-ffmpeg-fixture");
  await writeFile(backup, bytes);
  const provenance = JSON.parse(
    await readFile(candidate.buildProvenance, "utf8"),
  );
  const entry = provenance.files.find(
    ({ path: relative }) => relative === "ffmpeg.dll.bak",
  );
  entry.length = bytes.length;
  entry.sha256 = sha256(bytes);
  await writeFile(candidate.buildProvenance, JSON.stringify(provenance));
  const evidence = JSON.parse(await readFile(candidate.evidencePath, "utf8"));
  evidence.artifacts.build_provenance = await descriptor(
    candidate.buildProvenance,
  );
  await writeFile(candidate.evidencePath, JSON.stringify(evidence));

  await assert.rejects(
    verifyNativeProvenance({
      evidencePath: candidate.evidencePath,
      workbenchCommit,
      codexCommit,
    }),
    /ffmpeg recovery pair identity is inconsistent/iu,
  );
});

test("native provenance rejects schema 2 field drift and reordered installed files", async (t) => {
  for (const mutate of [
    (document) => {
      delete document.runtimeLockDigest;
    },
    (document) => {
      document.schemaVersion = 1;
    },
    (document) => {
      document.files.reverse();
    },
    (document) => {
      document.signingProbe.signature.digestAlgorithm = "sha1";
    },
  ]) {
    await t.test(mutate.toString().slice(0, 48), async (subtest) => {
      const candidate = await fixture(subtest);
      const document = JSON.parse(
        await readFile(candidate.buildProvenance, "utf8"),
      );
      mutate(document);
      await writeFile(candidate.buildProvenance, JSON.stringify(document));
      const evidence = JSON.parse(
        await readFile(candidate.evidencePath, "utf8"),
      );
      evidence.artifacts.build_provenance = await descriptor(
        candidate.buildProvenance,
      );
      await writeFile(candidate.evidencePath, JSON.stringify(evidence));
      await assert.rejects(
        verifyNativeProvenance({
          evidencePath: candidate.evidencePath,
          workbenchCommit,
          codexCommit,
        }),
        /build provenance|file set|signing evidence/u,
      );
    });
  }
});
