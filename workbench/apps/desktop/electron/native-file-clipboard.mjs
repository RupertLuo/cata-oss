import path from "node:path";

export function fileClipboardCommand({
  platform = process.platform,
  powershellExecutable = null,
} = {}) {
  if (platform === "win32") {
    if (
      typeof powershellExecutable !== "string"
      || !path.win32.isAbsolute(powershellExecutable)
      || path.win32.basename(powershellExecutable).toLowerCase() !== "pwsh.exe"
    ) {
      throw new Error("Bundled PowerShell is required for the Windows file clipboard.");
    }
    return {
      executable: powershellExecutable,
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Set-Clipboard -LiteralPath $env:CATALYST_CLIPBOARD_PATH",
      ],
    };
  }
  if (platform === "darwin") {
    return {
      executable: "osascript",
      args: ["-e", 'set the clipboard to (POSIX file (system attribute "CATALYST_CLIPBOARD_PATH"))'],
    };
  }
  return null;
}
