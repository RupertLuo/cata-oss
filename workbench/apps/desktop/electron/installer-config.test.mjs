import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";

const previousPlatform = process.env.CATALYST_ELECTRON_PLATFORM;
process.env.CATALYST_ELECTRON_PLATFORM = "windows-x64";
const { default: builderConfig } =
  await import("../electron-builder.config.mjs");
if (previousPlatform === undefined)
  delete process.env.CATALYST_ELECTRON_PLATFORM;
else process.env.CATALYST_ELECTRON_PLATFORM = previousPlatform;

const installerSource = await readFile(
  new URL("../build/installer.nsh", import.meta.url),
  "utf8",
);
const gitignore = await readFile(
  new URL("../../../.gitignore", import.meta.url),
  "utf8",
);
const launcherSource = await readFile(
  new URL("../../windows-doctor/src/bin/catalyst-launcher.rs", import.meta.url),
  "utf8",
);
const mainSource = await readFile(
  new URL("./main.mjs", import.meta.url),
  "utf8",
);
const desktopAlertsSource = await readFile(
  new URL("./desktop-alerts.mjs", import.meta.url),
  "utf8",
);
const { CATALYST_APP_USER_MODEL_ID } = await import("./app-identity.mjs");

test("Windows package includes the native launcher and process supervisor beside Electron", () => {
  assert.deepEqual(
    builderConfig.extraFiles
      .filter((entry) => entry.to.endsWith(".exe"))
      .map((entry) => entry.to)
      .sort(),
    ["Cata Launcher.exe", "Cata Process Supervisor.exe"],
  );
});

test("formal packaging verifies a schema-v3 slim vendor before Electron is packed", () => {
  assert.match(
    builderConfig.beforePack.toString(),
    /verifySlimCatalystPackage/u,
  );
  assert.equal(builderConfig.extraResources.length, 1);
  assert.equal(builderConfig.extraResources[0].to, "catalyst");
  assert.match(
    builderConfig.extraResources[0].from,
    /vendor[\\/]catalyst[\\/]packaged[\\/]windows-x64$/u,
  );
  assert.equal(builderConfig.extraMetadata.catalystRunProfile, "adhoc");
});

test("Windows packaging creates and re-verifies the pinned ffmpeg recovery backup", () => {
  assert.match(
    builderConfig.beforePack.toString(),
    /verifyWindowsFfmpegSource/u,
  );
  assert.match(builderConfig.afterPack.toString(), /stageWindowsFfmpegBackup/u);
  assert.match(builderConfig.afterSign.toString(), /verifyWindowsFfmpegPair/u);
});

test("packages the staged Cata Office runtime outside the asar boundary", () => {
  assert.ok(builderConfig.files.includes("build/cata-office/**/*"));
  assert.ok(builderConfig.asarUnpack.includes("build/cata-office/**/*"));
  assert.ok(builderConfig.asarUnpack.includes("electron/**/*.mjs"));
  assert.ok(builderConfig.asarUnpack.includes("node_modules/{xlsx,cfb,ssf,codepage,crc-32,adler-32,wmf,word,frac}/**/*"));
});

test("Windows startup acceptance uses an isolated builder output", () => {
  const configUrl = new URL("../electron-builder.config.mjs", import.meta.url)
    .href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import(${JSON.stringify(configUrl)}).then(({ default: value }) => process.stdout.write(value.directories.output))`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        CATALYST_ELECTRON_PLATFORM: "windows-x64",
        CATALYST_TEST_BUILD: "1",
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "out-startup-test");
  assert.match(gitignore, /^\/apps\/desktop\/out-startup-test\/$/mu);
});

test("NSIS routes shortcuts and the finish action through the same native launcher entry", () => {
  const customInstallStart = installerSource.indexOf("!macro customInstall");
  const customInstallEnd = installerSource.indexOf(
    "!macroend",
    customInstallStart,
  );
  const customInstall = installerSource.slice(
    customInstallStart,
    customInstallEnd,
  );

  assert.ok(customInstallStart >= 0);
  assert.ok(customInstallEnd > customInstallStart);
  assert.equal(builderConfig.nsis.perMachine, true);
  assert.equal(builderConfig.nsis.packElevateHelper, true);
  assert.doesNotMatch(customInstall, /\$keepShortcuts/u);
  assert.match(customInstall, /CreateShortCut[^\n]+Cata Launcher\.exe/u);
  assert.match(
    customInstall,
    /\$\{If\} \$\{FileExists\} "\$newStartMenuLink"[^]*StrCpy \$launchLink "\$newStartMenuLink"[^]*\$\{Else\}[^]*StrCpy \$launchLink "\$INSTDIR\\Cata Launcher\.exe"[^]*\$\{EndIf\}/u,
    "the finish action must use the installed shortcut when it exists and fall back to the Launcher only when no shortcut was created",
  );
  assert.match(installerSource, /WriteRegStr HKLM[^\n]+InstallLocation/u);
  assert.match(installerSource, /WriteRegStr HKLM[^\n]+installSessionId/u);
  assert.match(
    customInstall,
    /\$\{If\} \$\{FileExists\} "\$newStartMenuLink"[\s\S]+Delete "\$newStartMenuLink"[\s\S]+CreateShortCut "\$newStartMenuLink" "\$INSTDIR\\Cata Launcher\.exe"/u,
    "fresh and updater installs must route an existing Start Menu shortcut through the native launcher",
  );
  assert.match(
    customInstall,
    /\$\{If\} \$\{FileExists\} "\$newDesktopLink"[\s\S]+Delete "\$newDesktopLink"[\s\S]+CreateShortCut "\$newDesktopLink" "\$INSTDIR\\Cata Launcher\.exe"/u,
    "fresh and updater installs must route an existing Desktop shortcut through the native launcher",
  );
  assert.match(
    customInstall,
    /SetShellVarContext current[^]*Delete "\$SMPROGRAMS\\Catalyst\.lnk"[^]*Delete "\$DESKTOP\\Catalyst\.lnk"[^]*SetShellVarContext all/u,
    "per-machine upgrades must remove legacy per-user shortcuts that bypass the Launcher",
  );
  assert.equal(
    launcherSource.match(
      /\[argument\] if argument == "--updated" => Some\(LaunchRequest::updated\(\)\)/gu,
    )?.length,
    2,
    "both production and fault-injection launcher parsers must accept electron-builder's updater restart argument",
  );
});

test("Windows binds the running window to the Launcher shortcut identity before creating UI", () => {
  const identityIndex = mainSource.indexOf(
    "app.setAppUserModelId(CATALYST_APP_USER_MODEL_ID)",
  );
  const firstWindowIndex = mainSource.indexOf("createStartupShellWindow({");

  assert.equal(builderConfig.appId, CATALYST_APP_USER_MODEL_ID);
  assert.equal(CATALYST_APP_USER_MODEL_ID, "com.ruipul.catalyst");
  assert.match(
    installerSource,
    /WinShell::SetLnkAUMI "\$newStartMenuLink" "\$\{APP_ID\}"/u,
  );
  assert.match(
    installerSource,
    /WinShell::SetLnkAUMI "\$newDesktopLink" "\$\{APP_ID\}"/u,
  );
  assert.ok(identityIndex >= 0, "Electron must use the packaged APP_ID");
  assert.ok(
    firstWindowIndex > identityIndex,
    "the process AUMI must exist before the first taskbar-visible window",
  );
  assert.doesNotMatch(
    desktopAlertsSource,
    /setAppUserModelId/u,
    "late optional tray setup must not own the process identity",
  );
});

test("NSIS uses the embedded process helper before destructive upgrade cleanup", () => {
  const helper = installerSource.indexOf('nsExec::ExecToLog');
  const failure = installerSource.indexOf('${ElseIf} $R0 != 0');
  const remove = installerSource.indexOf('RMDir /r "$R2"');
  for (const prerequisite of ['SetOutPath "$TEMP"', 'InitPluginsDir']) {
    const position = installerSource.indexOf(prerequisite);
    assert.ok(position >= 0 && position < helper);
  }
  assert.match(installerSource, /File \/oname=\$PLUGINSDIR\\catalyst-installer-processes\.ps1 "\$\{BUILD_RESOURCES_DIR\}\\installer-processes\.ps1"/u);
  assert.match(installerSource, /-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\$PLUGINSDIR\\catalyst-installer-processes\.ps1"/u);
  assert.match(installerSource, /nsExec::ExecToLog[^\n]+\n  Pop \$R0/u);
  for (const [name, value] of [
    ["TARGET_ROOT", "$INSTDIR"],
    ["MACHINE_ROOT", "$R2"],
    ["USER_ROOT", "$R3"],
    ["APP_FILENAME", "${APP_EXECUTABLE_FILENAME}"],
    ["SOURCE", "$EXEPATH"],
  ]) {
    const setContext = installerSource.indexOf(`("CATALYST_INSTALL_${name}", "${value}")`);
    assert.ok(setContext >= 0 && setContext < helper);
    assert.ok(installerSource.indexOf(`("CATALYST_INSTALL_${name}", "")`) > helper);
  }
  assert.match(installerSource, /!ifdef BUILD_UNINSTALLER\s+[^\n]+"CATALYST_INSTALL_IS_UNINSTALL", "1"/u);
  assert.match(installerSource, /\$\{If\} \$R0 == 3[^]*Move the installer outside[^]*SetErrorLevel 3\s+Quit/u);
  assert.ok(helper >= 0 && failure > helper && remove > failure);
  assert.match(installerSource.slice(failure, remove), /SetErrorLevel 2\s+Quit/u);
  assert.doesNotMatch(installerSource, /!insertmacro (?:KILL_PROCESS|FIND_PROCESS|_CHECK_APP_RUNNING)|\$\{nsProcess::(?:KillProcess|CloseProcess)\}/u);
});

test("Windows upgrade cleanup preserves user data and keeps the existing install identity guard", () => {
  assert.equal(builderConfig.nsis.include, "installer.nsh");
  assert.equal(builderConfig.nsis.deleteAppDataOnUninstall, false);
  assert.match(installerSource, /\$R2 == "\$INSTDIR"/u);
  assert.match(installerSource, /\$\{FileExists\} "\$R2\\\$\{APP_EXECUTABLE_FILENAME\}"/u);
  assert.match(installerSource, /\$\{OrIf\} \$\{FileExists\} "\$R2\\Catalyst\.exe"/u);
  assert.match(installerSource, /\$\{OrIf\} \$\{FileExists\} "\$R2\\Catalyst Preview\.exe"/u);
  assert.doesNotMatch(installerSource, /\$APPDATA|\$LOCALAPPDATA|taskkill|\/im|\*\.exe/iu);
});

test("NSIS leaves model preparation to the non-blocking application startup path", () => {
  assert.doesNotMatch(
    installerSource,
    /Win32_ComputerSystem|Win32_UserProfile/u,
  );
  assert.doesNotMatch(installerSource, /install-desktop-runtime|--json-lines/u);
  assert.doesNotMatch(installerSource, /runtime-components\\windows-x64/u);
  assert.doesNotMatch(installerSource, /RMDir[^\n]+runtime-components/iu);
});
