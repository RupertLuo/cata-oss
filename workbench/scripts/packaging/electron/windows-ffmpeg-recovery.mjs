import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, open, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(
  path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))),
);
const lockPath = path.join(
  repoRoot,
  "apps",
  "desktop",
  "build",
  "windows-electron-recovery.lock.json",
);

export async function loadWindowsElectronRecoveryContract() {
  const value = JSON.parse(await readFile(lockPath, "utf8"));
  const ffmpeg = value?.files?.["ffmpeg.dll"];
  if (
    value?.schemaVersion !== 1
    || !/^\d+\.\d+\.\d+$/u.test(value?.electronVersion ?? "")
    || !Number.isSafeInteger(ffmpeg?.length)
    || ffmpeg.length < 1
    || !/^[a-f0-9]{64}$/u.test(ffmpeg?.sha256 ?? "")
  ) {
    throw new Error("Windows Electron recovery contract is invalid.");
  }
  return value;
}

export async function verifyWindowsFfmpegSource(desktopRoot) {
  const contract = await loadWindowsElectronRecoveryContract();
  const electronRoot = path.join(desktopRoot, "node_modules", "electron");
  const installedElectron = JSON.parse(
    await readFile(path.join(electronRoot, "package.json"), "utf8"),
  );
  if (installedElectron.version !== contract.electronVersion) {
    throw new Error(
      "Electron version does not match the Windows recovery contract.",
    );
  }
  const source = path.join(electronRoot, "dist", "ffmpeg.dll");
  await verifyRecoveryFile(source, contract.files["ffmpeg.dll"]);
  return { contract, source };
}

export async function stageWindowsFfmpegBackup(appOutDir) {
  const contract = await loadWindowsElectronRecoveryContract();
  const primary = path.join(appOutDir, "ffmpeg.dll");
  const backup = path.join(appOutDir, "ffmpeg.dll.bak");
  await verifyRecoveryFile(primary, contract.files["ffmpeg.dll"]);
  await copyFile(primary, backup, constants.COPYFILE_EXCL);
  await verifyRecoveryFile(backup, contract.files["ffmpeg.dll"]);
  return backup;
}

export async function verifyWindowsFfmpegPair(appOutDir) {
  const contract = await loadWindowsElectronRecoveryContract();
  await Promise.all([
    verifyRecoveryFile(
      path.join(appOutDir, "ffmpeg.dll"),
      contract.files["ffmpeg.dll"],
    ),
    verifyRecoveryFile(
      path.join(appOutDir, "ffmpeg.dll.bak"),
      contract.files["ffmpeg.dll"],
    ),
  ]);
}

async function verifyRecoveryFile(file, expected) {
  const metadata = await lstat(file);
  if (
    !metadata.isFile()
    || metadata.isSymbolicLink()
    || metadata.nlink !== 1
    || metadata.size !== expected.length
  ) {
    throw new Error(
      `Windows Electron recovery file is invalid: ${path.basename(file)}`,
    );
  }
  const handle = await open(file, "r");
  const digest = createHash("sha256");
  try {
    for await (const chunk of handle.createReadStream()) digest.update(chunk);
  } finally {
    await handle.close();
  }
  if (digest.digest("hex") !== expected.sha256) {
    throw new Error(
      `Windows Electron recovery digest does not match: ${path.basename(file)}`,
    );
  }
}
