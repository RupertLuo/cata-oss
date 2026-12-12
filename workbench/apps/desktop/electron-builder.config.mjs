import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveBuilderRunProfile,
  runProfileVendorRoot,
} from "./electron/run-profile.mjs";
import { CATALYST_APP_USER_MODEL_ID } from "./electron/app-identity.mjs";
import { buildCataShareExtension } from "../../scripts/packaging/platform/macos/cata-share-extension.mjs";
import {
  resolveDesktopPackageVersion,
} from "../../scripts/release/desktop/desktop-package-version.mjs";

import {
  MAC_UPDATE_ARCHIVE_LIMIT_BYTES,
  verifyMacAudioInputEntitlement,
  verifyMacUpdateArchiveSize,
  verifyRendererBundle,
  verifySlimCatalystPackage,
} from "../../scripts/verify-packaged-catalyst.mjs";
import {
  MACOS_CATALYST_OWNED_RUNTIME_PREFIXES,
  verifyMacDeveloperIdTree,
} from "../../scripts/packaging/platform/macos/macos-code-signing.mjs";
import { installSquirrelFramework } from "../../scripts/packaging/platform/macos/macos-squirrel-framework.mjs";
import { refreshCataOfficeSidecarManifest } from "../../scripts/build-cata-office-editors.mjs";
import { verifyPackagedMcpEntrypoints } from "../../scripts/packaging/electron/verify-packaged-mcp.mjs";
import { resolveCataOfficeEditorLayout } from "./electron/cata-office/editor-layout.mjs";
import {
  stageWindowsFfmpegBackup,
  verifyWindowsFfmpegPair,
  verifyWindowsFfmpegSource,
} from "../../scripts/packaging/electron/windows-ffmpeg-recovery.mjs";

export { MAC_UPDATE_ARCHIVE_LIMIT_BYTES };

const desktopRoot = path.dirname(fileURLToPath(import.meta.url));
const desktopPackage = JSON.parse(
  readFileSync(path.join(desktopRoot, "package.json"), "utf8"),
);
const packageVersion = resolveDesktopPackageVersion(desktopPackage.version);
const platform = process.env.CATALYST_ELECTRON_PLATFORM || hostPlatform();
const runProfile = resolveBuilderRunProfile();
const packagedVendorRoot = runProfileVendorRoot(
  desktopRoot,
  platform,
  runProfile,
);
const macosRelease =
  platform === "darwin-arm64" && process.env.CATALYST_MACOS_RELEASE === "1";
const windowsRelease =
  platform === "windows-x64" && process.env.CATALYST_WINDOWS_RELEASE === "1";
const windowsTestBuild =
  platform === "windows-x64" && process.env.CATALYST_TEST_BUILD === "1";
const workbenchBuildCommit =
  runProfile.mode === "formal-release"
    ? requiredEnvironment(
        "CATALYST_WORKBENCH_COMMIT",
        "formal release provenance",
      )
    : process.env.CATALYST_WORKBENCH_COMMIT?.trim() || null;
if (
  workbenchBuildCommit !== null
  && !/^[0-9a-f]{40}$/u.test(workbenchBuildCommit)
) {
  throw new Error(
    "CATALYST_WORKBENCH_COMMIT must be an exact 40-character Git commit.",
  );
}
const windowsCertificateSha1 = windowsRelease
  ? requiredEnvironment("CATALYST_WINDOWS_CERT_SHA1", "formal Windows release")
      .replace(/\s+/gu, "")
      .toUpperCase()
  : null;
const windowsPublisher = windowsRelease
  ? requiredEnvironment("CATALYST_WINDOWS_PUBLISHER", "formal Windows release")
  : null;
const windowsTimestampUrl = windowsRelease
  ? requiredEnvironment(
      "CATALYST_WINDOWS_TIMESTAMP_URL",
      "formal Windows release",
    )
  : null;
const windowsRuntimeSignExts = windowsRelease
  ? loadWindowsRuntimeSignExclusions(
      path.join(packagedVendorRoot, "bundled-manifest.json"),
    )
  : undefined;

if (windowsRelease && !/^[0-9A-F]{40}$/u.test(windowsCertificateSha1)) {
  throw new Error(
    "CATALYST_WINDOWS_CERT_SHA1 must be a 40-character SHA-1 certificate thumbprint.",
  );
}
const signingIdentity = macosRelease
  ? requiredEnvironment("APPLE_SIGNING_IDENTITY")
  : "-";
const signingTeamId = macosRelease
  ? requiredEnvironment("APPLE_TEAM_ID")
  : null;
// The two consumers of this identity disagree on its shape. `codesign --sign` wants the full
// certificate name, which is what APPLE_SIGNING_IDENTITY carries and what our own signing calls
// pass. electron-builder refuses it — "Please remove prefix "Developer ID Application:" from the
// specified name" — because it picks the certificate type itself and only wants the name after it.
const builderSigningIdentity = macosRelease
  ? signingIdentity.replace(/^Developer ID Application:\s*/u, "")
  : signingIdentity;
const squirrelFramework = macosRelease
  ? requiredEnvironment(
      "CATALYST_SQUIRREL_FRAMEWORK",
      "formal macOS release with streaming updates",
    )
  : process.env.CATALYST_SQUIRREL_FRAMEWORK?.trim();

export default {
  appId: CATALYST_APP_USER_MODEL_ID,
  // Presentation and new-install filenames. Keep appId stable for updates; installer.nsh and
  // installer-processes.ps1 explicitly recognize the legacy Catalyst executable names.
  productName: "Cata",
  // Runtime channel selection replaces this URL before every check. Keeping a generic publisher
  // in the build config makes electron-builder emit app-update.yml and the latest*.yml/blockmap
  // files, while every build command still uses --publish never.
  publish: [
    {
      provider: "generic",
      url: "https://updates-api.wisetokenai.com",
    },
  ],
  forceCodeSigning: macosRelease || windowsRelease,
  asar: true,
  npmRebuild: false,
  directories: {
    output: windowsTestBuild ? "out-startup-test" : "out",
    buildResources: "build",
  },
  files: [
    "dist/**/*",
    "build/icon.png",
    "build/icon-dark.png",
    "build/cata-wordmark.svg",
    "build/cata-office/**/*",
    "electron/**/*",
    "package.json",
  ],
  extraFiles:
    platform === "windows-x64"
      ? [
          {
            from: path.join(
              desktopRoot,
              "build",
              "windows-native",
              "Cata Launcher.exe",
            ),
            to: "Cata Launcher.exe",
          },
          {
            from: path.join(
              desktopRoot,
              "build",
              "windows-native",
              "Cata Process Supervisor.exe",
            ),
            to: "Cata Process Supervisor.exe",
          },
        ]
      : [],
  asarUnpack: [
    // Managed Node subprocesses cannot resolve imports left inside app.asar.
    // Keep Electron modules together, including shared transitive dependencies.
    "electron/**/*.mjs",
    "node_modules/{proper-lockfile,graceful-fs,retry,signal-exit}/**/*",
    "node_modules/{xlsx,cfb,ssf,codepage,crc-32,adler-32,wmf,word,frac}/**/*",
    "build/cata-office/**/*",
    "node_modules/ws/**/*",
  ],
  extraMetadata: {
    ...(packageVersion === desktopPackage.version ? {} : { version: packageVersion }),
    catalystRunProfile: runProfile.mode,
    ...(workbenchBuildCommit === null
      ? {}
      : { catalystWorkbenchCommit: workbenchBuildCommit }),
  },
  extraResources: [
    {
      from: packagedVendorRoot,
      to: "catalyst",
    },
  ],
  beforePack: async () => {
    await verifyRendererBundle(desktopRoot);
    if (platform === "windows-x64")
      await verifyWindowsFfmpegSource(desktopRoot);
    // Every electron-builder output is a packaged application, and packaged startup rejects the
    // schema-2 development vendor. Keep this gate unconditional so a missing environment flag can
    // never turn a successful build into an application that deterministically fails at startup.
    await verifySlimCatalystPackage(packagedVendorRoot, {
      platform,
    });
  },
  afterPack: async (context) => {
    const resourcesRoot = platform === "darwin-arm64"
      ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
      : path.join(context.appOutDir, "resources");
    verifyPackagedMcpEntrypoints(resourcesRoot);
    if (platform === "darwin-arm64") {
      await buildCataShareExtension({
        appPath: path.dirname(path.dirname(resourcesRoot)),
        repositoryRoot: path.resolve(desktopRoot, "../.."),
        version: packageVersion,
        production: macosRelease,
        identity: signingIdentity,
        teamId: signingTeamId,
      });
    }
    if (platform === "windows-x64") {
      await stageWindowsFfmpegBackup(context.appOutDir);
      return;
    }
    if (platform !== "darwin-arm64" || !squirrelFramework) return;
    const product = context.packager.appInfo.productFilename;
    await installSquirrelFramework({
      appPath: path.join(context.appOutDir, `${product}.app`),
      sourceFramework: path.resolve(squirrelFramework),
    });
  },
  afterSign: async (context) => {
    if (platform === "windows-x64") {
      await verifyWindowsFfmpegPair(context.appOutDir);
      const packagedDesktopRoot = path.join(
        context.appOutDir,
        "resources",
        "app.asar",
      );
      await refreshCataOfficeSidecarManifest({
        editorRoot: path.join(
          `${packagedDesktopRoot}.unpacked`,
          "build",
          "cata-office",
        ),
        platform,
      });
      await resolveCataOfficeEditorLayout({
        desktopRoot: packagedDesktopRoot,
        platform: "win32",
        arch: "x64",
      });
      const packagedCatalyst = path.join(
        context.appOutDir,
        "resources",
        "catalyst",
      );
      await verifySlimCatalystPackage(packagedCatalyst, { platform });
      return;
    }
    if (platform !== "darwin-arm64") return;
    const product = context.packager.appInfo.productFilename;
    const packagedApp = path.join(context.appOutDir, `${product}.app`);
    await resolveCataOfficeEditorLayout({
      desktopRoot: path.join(packagedApp, "Contents", "Resources", "app.asar"),
      platform: "darwin",
      arch: "arm64",
    });
    const packagedCatalyst = path.join(
      packagedApp,
      "Contents",
      "Resources",
      "catalyst",
    );
    await verifySlimCatalystPackage(packagedCatalyst, { platform });
    if (macosRelease) {
      await verifyMacDeveloperIdTree(packagedCatalyst, {
        expectedTeamId: signingTeamId,
        ownedRelativePrefixes: MACOS_CATALYST_OWNED_RUNTIME_PREFIXES,
      });
    }
    await verifyMacAudioInputEntitlement(packagedApp);
  },
  afterAllArtifactBuild: async (context) => {
    if (platform === "darwin-arm64") {
      await verifyMacUpdateArchiveSize(context.artifactPaths);
    }
    return [];
  },
  mac: {
    identity: builderSigningIdentity,
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.inherit.plist",
    extendInfo: {
      CFBundleDisplayName: "Cata",
      NSMicrophoneUsageDescription:
        "Cata 需要使用麦克风来录制会议并生成逐字稿。",
    },
    // Formal preparation signs the Runtime and XLSX sidecar before their manifests are finalized.
    // Preserve those immutable signatures instead of having electron-builder overwrite them.
    signIgnore: [
      // Already signed with the extension's sandbox entitlements in afterPack.
      String.raw`/Contents/PlugIns/CataShare\.appex(?:/|$)`,
      String.raw`/Contents/Resources/catalyst(?:/|$)`,
      String.raw`/Contents/Resources/app\.asar\.unpacked/build/cata-office/native/xlsx-sidecar$`,
    ],
    target: ["dmg", "zip"],
    category: "public.app-category.developer-tools",
    icon: "build/icon.icns",
    hardenedRuntime: true,
    // The release script notarizes and staples the outer DMG after electron-builder finishes.
    // Do not let electron-builder also submit the intermediate App ZIP: Apple recommends
    // notarizing only the outermost distribution container, and the redundant submission blocks
    // DMG creation whenever the service leaves the intermediate ZIP in `In Progress`.
    notarize: false,
    // Keep the product compatibility floor aligned with the supported macOS validation matrix.
    minimumSystemVersion: "13.5",
    artifactName: "Cata-${version}-${arch}.${ext}",
  },
  dmg: {
    // dmg-builder signs only on `options.sign === true`; unset means an UNSIGNED disk image, and
    // its default has been false since electron-builder 23. A stapled notarization ticket does not
    // make up for it — `stapler validate` passed on the unsigned 0.1.19 DMG while Gatekeeper still
    // answered `rejected: source=no usable signature`.
    sign: macosRelease,
  },
  win: {
    target: ["nsis"],
    icon: "build/icon.ico",
    artifactName: "Cata-${version}-${arch}-setup.${ext}",
    // The bundled Runtime is signed and hashed before packaging. Re-signing those executables
    // here changes their bytes and correctly trips the packaged Runtime integrity manifest.
    // Exact negative suffixes keep electron-builder responsible for Cata.exe, the launcher,
    // process supervisor, elevation helper, uninstaller, and final installer while
    // preserving Runtime bytes.
    signExts: windowsRuntimeSignExts,
    signtoolOptions: windowsRelease
      ? {
          certificateSha1: windowsCertificateSha1,
          publisherName: windowsPublisher,
          rfc3161TimeStampServer: windowsTimestampUrl,
          signingHashAlgorithms: ["sha256"],
        }
      : undefined,
  },
  nsis: {
    oneClick: false,
    perMachine: true,
    // electron-updater reads isAdminRightsRequired from latest.yml. electron-builder only emits
    // it for assisted per-machine installers when this option is explicitly true; without it the
    // updater launches the requireAdministrator setup directly and a background update ends as
    // ERROR_CANCELLED instead of using the packaged elevation helper for a visible UAC prompt.
    packElevateHelper: true,
    allowToChangeInstallationDirectory: true,
    include: "installer.nsh",
    deleteAppDataOnUninstall: false,
    // Registry identity remains stable; upgrades reuse the registered installation directory.
    shortcutName: "Cata",
    createDesktopShortcut: "always",
    createStartMenuShortcut: true,
  },
};

export function windowsRuntimeSignExclusions(manifest, separator = path.sep) {
  if (!Array.isArray(manifest?.files)) {
    throw new Error("Windows bundled Runtime manifest has no file inventory.");
  }
  return manifest.files
    .map((file) => file?.path)
    .filter(
      (relative) =>
        typeof relative === "string" && relative.toLowerCase().endsWith(".exe"),
    )
    .map((relative) => {
      if (
        relative.startsWith("/")
        || relative.includes("..")
        || relative.includes("\\")
      ) {
        throw new Error(
          `Invalid Windows bundled Runtime executable path: ${relative}`,
        );
      }
      return `!${separator}resources${separator}catalyst${separator}${relative.replaceAll("/", separator)}`;
    });
}

function loadWindowsRuntimeSignExclusions(manifestPath) {
  // Config-only unit tests intentionally do not prepare a multi-gigabyte vendor tree. A real
  // package without this manifest is rejected by beforePack before any executable can be signed.
  if (!existsSync(manifestPath)) return undefined;
  return windowsRuntimeSignExclusions(
    JSON.parse(readFileSync(manifestPath, "utf8")),
  );
}

function hostPlatform() {
  if (process.platform === "darwin" && process.arch === "arm64")
    return "darwin-arm64";
  if (process.platform === "win32" && process.arch === "x64")
    return "windows-x64";
  throw new Error(
    `Unsupported Electron packaging host: ${process.platform}-${process.arch}.`,
  );
}

function requiredEnvironment(name, purpose = "formal macOS release") {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for a ${purpose}.`);
  return value;
}
