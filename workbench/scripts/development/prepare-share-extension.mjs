// Opt-in source development: modifies only this worktree's Electron distribution.
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCataShareExtension } from "../packaging/platform/macos/cata-share-extension.mjs";

if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Share Extension development requires Apple Silicon macOS.");
const run = promisify(execFile);
const repositoryRoot = await realpath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
const require = createRequire(path.join(repositoryRoot, "apps/desktop/package.json"));
const executable = await realpath(require("electron"));
if (!executable.startsWith(`${repositoryRoot}/node_modules/`)) throw new Error("Electron must be installed in this worktree.");
const appPath = path.dirname(path.dirname(path.dirname(executable)));
const hostBundleIdentifier = `com.ruipul.catalyst.development.${createHash("sha256").update(repositoryRoot).digest("hex").slice(0, 20)}`;
const info = path.join(appPath, "Contents/Info.plist");
for (const [key, value] of [["CFBundleIdentifier", hostBundleIdentifier], ["CFBundleName", "Cata Share Development"], ["CFBundleDisplayName", "Cata 分享开发版"]]) {
  await run("/usr/libexec/PlistBuddy", ["-c", `Set :${key} ${value}`, info]);
}
await buildCataShareExtension({ appPath, repositoryRoot, version: require("./package.json").version, production: false, identity: "-", hostBundleIdentifier });
const builderRequire = createRequire(require.resolve("electron-builder"));
const signingRequire = createRequire(builderRequire.resolve("app-builder-lib"));
const { signAsync } = signingRequire("@electron/osx-sign");
await signAsync({
  app: appPath, platform: "darwin", identity: "-", identityValidation: false,
  preAutoEntitlements: false, preEmbedProvisioningProfile: false,
  ignore: (file) => file.includes("/PlugIns/CataShare.appex"),
  optionsForFile: (file) => ({
    entitlements: path.join(repositoryRoot, file === appPath ? "apps/desktop/build/entitlements.mac.plist" : "apps/desktop/build/entitlements.mac.inherit.plist"),
    hardenedRuntime: true, timestamp: "none",
  }),
});
await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
await run("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", ["-f", appPath]);
await run("/usr/bin/pluginkit", ["-a", path.join(appPath, "Contents/PlugIns/CataShare.appex")]);
console.log(`Development share extension registered in ${appPath}`);
