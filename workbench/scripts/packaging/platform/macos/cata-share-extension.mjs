// Boundary: package one native Share Extension before the containing app is signed.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

const execute = promisify(execFile);
export function shareExtensionConfiguration({ production, repositoryRoot, hostBundleIdentifier = "com.ruipul.catalyst" }) {
  const suffix = production ? "production" : `development-${createHash("sha256").update(repositoryRoot).digest("hex").slice(0, 20)}`;
  return {
    version: 1,
    bundleIdentifier: `${hostBundleIdentifier}.share.${suffix}`,
    relativeInboxPath: `Library/Application Support/CataShare/${suffix}`,
    displayName: production ? "发给 Cata" : "发给 Cata（开发版）",
  };
}

function plist(values) {
  const escape = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const encode = (value) => typeof value === "boolean" ? `<${value}/>`
    : typeof value === "number" ? `<integer>${value}</integer>`
    : Array.isArray(value) ? `<array>${value.map(encode).join("")}</array>`
    : typeof value === "object" ? `<dict>${Object.entries(value).map(([key, entry]) => `<key>${escape(key)}</key>${encode(entry)}`).join("")}</dict>`
    : `<string>${escape(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0">${encode(values)}</plist>\n`;
}

export async function buildCataShareExtension({ appPath, repositoryRoot, version, production, identity, teamId, hostBundleIdentifier, run = execute }) {
  if (production && (!identity || identity === "-" || !teamId)) throw new Error("Share Extension requires the release signing identity and Team ID.");
  const root = await realpath(repositoryRoot);
  const configuration = shareExtensionConfiguration({ production, repositoryRoot: root, hostBundleIdentifier });
  const bundleVersion = String(version).split("-")[0];
  if (!/^\d+\.\d+\.\d+$/u.test(bundleVersion)) throw new Error("Invalid Share Extension bundle version.");
  const contents = path.join(appPath, "Contents");
  const bundle = path.join(contents, "PlugIns", "CataShare.appex");
  const buildRoot = path.join(root, "apps/desktop/build/macos-share");
  await mkdir(path.join(bundle, "Contents/MacOS"), { recursive: true });
  await mkdir(buildRoot, { recursive: true });
  const entitlements = path.join(buildRoot, "entitlements.plist");
  await writeFile(entitlements, plist({
    "com.apple.security.app-sandbox": true,
    // Developer ID distribution: a narrow, app-owned exchange directory.
    // No access to WeChat containers, Cata databases or network capabilities.
    "com.apple.security.temporary-exception.files.home-relative-path.read-write": [`/${configuration.relativeInboxPath}/`],
  }));
  await writeFile(path.join(bundle, "Contents/Info.plist"), plist({
    CFBundleIdentifier: configuration.bundleIdentifier,
    CFBundleExecutable: "CataShare",
    CFBundleName: "CataShare",
    CFBundleDisplayName: configuration.displayName,
    CFBundlePackageType: "XPC!",
    CFBundleVersion: bundleVersion,
    CFBundleShortVersionString: bundleVersion,
    LSMinimumSystemVersion: "13.5",
    CataShareInboxPath: configuration.relativeInboxPath,
    NSExtension: {
      NSExtensionPointIdentifier: "com.apple.share-services",
      NSExtensionPrincipalClass: "CataShareViewController",
      NSExtensionAttributes: { NSExtensionActivationRule: { NSExtensionActivationDictionaryVersion: 2, NSExtensionActivationSupportsFileWithMaxCount: 32 } },
    },
  }));
  const source = path.join(root, "apps/macos-share/Sources");
  await run("/usr/bin/xcrun", ["swiftc", "-O", "-target", "arm64-apple-macosx13.5", "-module-cache-path", path.join(buildRoot, "module-cache"),
    "-module-name", "CataShare", "-framework", "AppKit", "-framework", "UniformTypeIdentifiers", "-Xlinker", "-e", "-Xlinker", "_NSExtensionMain",
    path.join(source, "main.swift"), path.join(source, "ShareViewController.swift"), "-o", path.join(bundle, "Contents/MacOS/CataShare")]);
  await run("/usr/bin/codesign", ["--force", "--sign", identity || "-", "--options", "runtime", "--entitlements", entitlements,
    ...(production ? ["--timestamp"] : []), bundle]);
  await run("/usr/bin/codesign", ["--verify", "--strict", bundle]);
  await writeFile(path.join(contents, "Resources/cata-share.json"), JSON.stringify(configuration));
  return configuration;
}
