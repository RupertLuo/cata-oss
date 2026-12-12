!include "LogicLib.nsh"

!macro customCheckAppRunning
  SetOutPath "$TEMP"
  ReadRegStr $R2 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ReadRegStr $R3 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation

  ; Do not use electron-builder's KILL_PROCESS/FIND_PROCESS macros here: their PowerShell
  ; branch matches every executable under INSTDIR, including setup itself. The embedded helper
  ; selects only packaged processes, protects its entire installer ancestry, and checks every
  ; old install root before any process termination or destructive upgrade work begins.
  InitPluginsDir
  ; NSIS on Windows splits File source paths on backslashes only.
  File /oname=$PLUGINSDIR\catalyst-installer-processes.ps1 "${BUILD_RESOURCES_DIR}\installer-processes.ps1"
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_TARGET_ROOT", "$INSTDIR").r0'
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_MACHINE_ROOT", "$R2").r0'
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_USER_ROOT", "$R3").r0'
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_APP_FILENAME", "${APP_EXECUTABLE_FILENAME}").r0'
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_SOURCE", "$EXEPATH").r0'
  !ifdef BUILD_UNINSTALLER
    System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_IS_UNINSTALL", "1").r0'
  !else
    System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_IS_UNINSTALL", "0").r0'
  !endif
  DetailPrint "Checking and closing Cata processes..."
  nsExec::ExecToLog `"$PowerShellPath" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\catalyst-installer-processes.ps1"`
  Pop $R0
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_TARGET_ROOT", "").r0'
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_MACHINE_ROOT", "").r0'
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_USER_ROOT", "").r0'
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_APP_FILENAME", "").r0'
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_SOURCE", "").r0'
  System::Call 'kernel32::SetEnvironmentVariable(t, t) i("CATALYST_INSTALL_IS_UNINSTALL", "").r0'
  ${If} $R0 == 3
    MessageBox MB_OK|MB_ICONSTOP "The installer is running from a Cata folder that must be replaced.$\r$\nMove the installer outside the Cata installation folder (for example, to Downloads), then run it again." /SD IDOK
    SetErrorLevel 3
    Quit
  ${ElseIf} $R0 != 0
    MessageBox MB_OK|MB_ICONSTOP "Cata processes could not be safely checked or closed.$\r$\nClose Cata and retry. If this continues, check that Windows PowerShell is available and permitted to run." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}

  ${If} $R2 == ""
    StrCpy $R2 "$R3"
  ${EndIf}
  ${If} $R2 == ""
    StrCpy $R2 "$INSTDIR"
  ${EndIf}

  !ifndef BUILD_UNINSTALLER
    ; Match both the new product and the two legacy entry names. The shared appId preserves the
    ; registered install location; a rebrand must not leave the previous binaries beside Cata.
    ${If} $R2 == "$INSTDIR"
    ${If} ${FileExists} "$R2\${APP_EXECUTABLE_FILENAME}"
    ${OrIf} ${FileExists} "$R2\Catalyst.exe"
    ${OrIf} ${FileExists} "$R2\Catalyst Preview.exe"
      DetailPrint "Removing the previous Cata program files..."
      SetOutPath "$TEMP"
      ClearErrors
      RMDir /r "$R2"
      ${If} ${Errors}
        MessageBox MB_OK|MB_ICONSTOP "The previous Cata installation could not be removed." /SD IDOK
        SetErrorLevel 2
        Quit
      ${EndIf}
      DeleteRegKey SHCTX "${UNINSTALL_REGISTRY_KEY}"
      DeleteRegKey SHCTX "${INSTALL_REGISTRY_KEY}"
      SetOutPath "$INSTDIR"
    ${EndIf}
    ${EndIf}
  !endif
!macroend

!macro customInstall
  ; Keep the native startup boundary reachable from every installed entry point. This allows the
  ; launcher to report Electron/asar/Chromium failures without a second Doctor executable. Fresh
  ; installs create Electron shortcuts and updater installs may preserve older shortcuts, so
  ; replace every shortcut that exists in either case.
  ${If} ${FileExists} "$newStartMenuLink"
    Delete "$newStartMenuLink"
    CreateShortCut "$newStartMenuLink" "$INSTDIR\Cata Launcher.exe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  ${EndIf}
  ${If} ${FileExists} "$newDesktopLink"
    Delete "$newDesktopLink"
    CreateShortCut "$newDesktopLink" "$INSTDIR\Cata Launcher.exe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  ${EndIf}

  ; Per-machine upgrades cannot see shortcuts left by an older per-user install while SHELL_CONTEXT
  ; is `all`. Remove only the two exact legacy product shortcuts, then restore the package context.
  ${If} $installMode == "all"
    SetShellVarContext current
    Delete "$SMPROGRAMS\Catalyst.lnk"
    Delete "$DESKTOP\Catalyst.lnk"
    SetShellVarContext all
  ${EndIf}

  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  ${If} ${FileExists} "$newStartMenuLink"
    StrCpy $launchLink "$newStartMenuLink"
  ${Else}
    StrCpy $launchLink "$INSTDIR\Cata Launcher.exe"
  ${EndIf}

  ; Keep an explicit machine-level record that startup diagnostics can correlate in later stages.
  System::Call 'kernel32::GetTickCount() i .r0'
  System::Call 'kernel32::GetCurrentProcessId() i .r1'
  StrCpy $R4 "${APP_ID}-$0-$1"
  WriteRegStr HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
  WriteRegStr HKLM "${INSTALL_REGISTRY_KEY}" installSessionId "$R4"

!macroend
