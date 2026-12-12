import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { fileClipboardCommand } from "./native-file-clipboard.mjs";

test("Windows file clipboard uses only the bundled PowerShell executable", () => {
  const executable = String.raw`C:\Program Files\Cata\resources\catalyst\runtime\powershell\7\pwsh.exe`;
  const command = fileClipboardCommand({
    platform: "win32",
    powershellExecutable: executable,
  });
  assert.equal(command.executable, executable);
  assert.deepEqual(command.args, [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "Set-Clipboard -LiteralPath $env:CATALYST_CLIPBOARD_PATH",
  ]);
  assert.equal(path.win32.basename(command.executable).toLowerCase(), "pwsh.exe");
});

test("Windows file clipboard fails closed without bundled PowerShell", () => {
  assert.throws(
    () => fileClipboardCommand({ platform: "win32", powershellExecutable: null }),
    /bundled PowerShell/i,
  );
});

test("macOS file clipboard keeps the native osascript path", () => {
  assert.deepEqual(fileClipboardCommand({ platform: "darwin" }), {
    executable: "osascript",
    args: ["-e", 'set the clipboard to (POSIX file (system attribute "CATALYST_CLIPBOARD_PATH"))'],
  });
});
