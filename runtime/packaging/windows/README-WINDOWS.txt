Catalyst Codex - Windows x64 internal test build
=================================================

Requirements
------------
- Windows 11 x64
- Windows Terminal with PowerShell
- No Rust installation is required

This package is unsigned and intended only for internal testing. Windows
SmartScreen may show a warning. Keep these four executables, provider catalog,
and runtime directory in the package layout shown by SHA256SUMS.txt:

- catalyst-app-server.exe
- catalyst-codex.exe
- codex-command-runner.exe
- codex-windows-sandbox-setup.exe
- provider-catalog.toml

The co-located checksums verify package consistency, not publisher identity.
Before bypassing SmartScreen, confirm the artifact came from the trusted
Windows x64 GitHub Actions run for the expected commit SHA.

Verify the package
------------------
From this directory in PowerShell:

  & {
      $expectedFiles = @("README-WINDOWS.txt", "catalyst-app-server.exe", "catalyst-codex.exe", "codex-command-runner.exe", "codex-windows-sandbox-setup.exe", "provider-catalog.toml")
      $expectedFiles += @("runtime/runtime-manifest.json", "runtime/node/LICENSE", "runtime/node/node.exe", "runtime/pandoc/COPYING.md", "runtime/pandoc/COPYRIGHT", "runtime/pandoc/pandoc.exe")
      [Array]::Sort($expectedFiles, [StringComparer]::Ordinal)
      $lines = @(Get-Content -LiteralPath .\SHA256SUMS.txt -ErrorAction Stop)
      if ($lines.Count -ne $expectedFiles.Count) {
          throw "Expected $($expectedFiles.Count) checksum lines, found $($lines.Count)"
      }

      $seen = @{}
      foreach ($line in $lines) {
          if ($line -cmatch '^([0-9a-f]{64})  (.+)$') {
              $expected = $Matches[1]
              $file = $Matches[2]
          } else {
              throw "Invalid checksum line: $line"
          }
          if (
              [IO.Path]::IsPathRooted($file) -or
              $file.Contains("\") -or
              ($file -split '/') -contains ".." -or
              ($file -split '/') -contains ""
          ) {
              throw "Unsafe checksum path: $file"
          }
          if ($expectedFiles -cnotcontains $file) {
              throw "Unexpected checksum file: $file"
          }
          if ($seen.ContainsKey($file)) {
              throw "Duplicate checksum file: $file"
          }
          if (-not (Test-Path -LiteralPath $file -PathType Leaf -ErrorAction Stop)) {
              throw "Missing package file: $file"
          }

          $seen[$file] = $true
          $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $file -ErrorAction Stop).Hash.ToLowerInvariant()
          if ($actual -cne $expected) {
              throw "Checksum mismatch: $file"
          }
          Write-Host "${file}: OK"
      }

      foreach ($file in $expectedFiles) {
          if (-not $seen.ContainsKey($file)) {
              throw "Missing checksum entry: $file"
          }
      }

      $root = (Resolve-Path . -ErrorAction Stop).Path.TrimEnd([char[]]@('\', '/'))
      $items = @(Get-ChildItem -LiteralPath $root -Recurse -Force -ErrorAction Stop)
      foreach ($item in $items) {
          if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
              throw "Package contains a reparse point: $($item.FullName)"
          }
      }
      [string[]]$actualFiles = @(
          $items |
              Where-Object { -not $_.PSIsContainer } |
              ForEach-Object { $_.FullName.Substring($root.Length + 1).Replace('\', '/') }
      )
      [string[]]$expectedPackageFiles = @($expectedFiles + "SHA256SUMS.txt")
      [Array]::Sort($actualFiles, [StringComparer]::Ordinal)
      [Array]::Sort($expectedPackageFiles, [StringComparer]::Ordinal)
      if (($actualFiles -join "`n") -cne ($expectedPackageFiles -join "`n")) {
          throw "Package file set does not match SHA256SUMS.txt"
      }
  }

  .\catalyst-codex.exe --version
  .\catalyst-app-server.exe --version

Start Catalyst
--------------
Keep the extracted package directory outside the agent workspace. From the
package directory, create a fresh unique disposable workspace under $env:TEMP,
seed its read test, and launch Catalyst:

  $workspace = Join-Path $env:TEMP ("catalyst-codex-acceptance-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $workspace -ErrorAction Stop | Out-Null
  Set-Content -LiteralPath (Join-Path $workspace "windows-read-smoke.txt") `
      -Value "Catalyst Windows acceptance input" -Encoding UTF8
  $env:CATALYST_PROVIDER_CATALOG_FILE = (Resolve-Path .\provider-catalog.toml).Path
  .\catalyst-codex.exe -C $workspace

When CODEX_HOME is unset, Catalyst stores product data under:

  $env:USERPROFILE\.catalyst

Use Catalyst app-server
-----------------------
The app-server contains the complete native Codex app-server protocol plus the
Catalyst provider, credential, model-routing, and Tavily search extensions. It
uses stdio by default, so launch it as a child process from your Windows app:

  $env:CATALYST_PROVIDER_CATALOG_FILE = (Resolve-Path .\provider-catalog.toml).Path
  .\catalyst-app-server.exe

Your client must complete the native initialize/initialized handshake before
using native or catalyst/* RPC methods. Use catalyst/provider/list for provider
and model controls; commit a provider choice by sending its provider-qualified
model ID to native thread/start or thread/settings/update.

Credentials
-----------
The Credential Manager persistence acceptance test below is TUI-only.
Environment-variable credentials must not be used for that test.

For a temporary PowerShell-only session outside the persistence test, read keys
without placing them in shell history, expose them only in this PowerShell
process for the Catalyst launch, and remove them immediately afterward:

  try {
      $env:CATALYST_SILICONFLOW_API_KEY = ([System.Net.NetworkCredential]::new("", (Read-Host "SiliconFlow key" -AsSecureString))).Password
      $env:CATALYST_DEEPSEEK_API_KEY = ([System.Net.NetworkCredential]::new("", (Read-Host "DeepSeek key" -AsSecureString))).Password
      $env:CATALYST_TAVILY_API_KEY = ([System.Net.NetworkCredential]::new("", (Read-Host "Tavily key" -AsSecureString))).Password
      .\catalyst-codex.exe -C $workspace
  } finally {
      Remove-Item Env:CATALYST_SILICONFLOW_API_KEY -ErrorAction SilentlyContinue
      Remove-Item Env:CATALYST_DEEPSEEK_API_KEY -ErrorAction SilentlyContinue
      Remove-Item Env:CATALYST_TAVILY_API_KEY -ErrorAction SilentlyContinue
  }

Never paste real credentials into commands, issue reports, or CI logs.

Market-report Word acceptance
-----------------------------
From the repository root, start a manual TUI acceptance run in a fresh
workspace with the packaged client:

  $workspace = Join-Path $env:TEMP ("catalyst-market-report-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $workspace | Out-Null
  & .\target\dist\windows-x64\catalyst-codex.exe -C $workspace

Ask Catalyst to use market-research-report to write a semiconductor industry
report, preserve its source registry and citations, and deliver Word through
the supported document workflow. The package already contains the managed Node
and Pandoc runtime; do not install another copy separately.

Manual acceptance checklist
---------------------------

1. Product startup and persistence (TUI-only)
   Before the first persistence-test launch, run:

     Remove-Item Env:CATALYST_DEEPSEEK_API_KEY -ErrorAction SilentlyContinue
     Remove-Item Env:CATALYST_QWEN_API_KEY -ErrorAction SilentlyContinue
     Remove-Item Env:CATALYST_TAVILY_API_KEY -ErrorAction SilentlyContinue
     .\catalyst-codex.exe -C $workspace

   [ ] The TUI opens in Windows Terminal.
   [ ] Enter all three credentials only through TUI onboarding, then close
       Catalyst normally.

   Before the second launch, run:

     Remove-Item Env:CATALYST_SILICONFLOW_API_KEY -ErrorAction SilentlyContinue
     Remove-Item Env:CATALYST_DEEPSEEK_API_KEY -ErrorAction SilentlyContinue
     Remove-Item Env:CATALYST_TAVILY_API_KEY -ErrorAction SilentlyContinue
     .\catalyst-codex.exe -C $workspace

   [ ] Credentials remain available through Windows Credential Manager.
   [ ] Configuration and session state survive restart.

2. DeepSeek
   [ ] Select deepseek/deepseek-v4-pro and complete a text conversation.
   [ ] Exercise DeepSeek V4 Pro reasoning modes `high` and `xhigh`.
   [ ] Ask it to create windows-deepseek-pro-tool-smoke.txt in the acceptance
       workspace and verify the file.
   [ ] Select deepseek/deepseek-v4-flash and complete a text conversation.
   [ ] Exercise DeepSeek V4 Flash reasoning modes `high` and `xhigh`.
   [ ] Ask it to create windows-deepseek-flash-tool-smoke.txt in the acceptance
       workspace and verify the file.

3. Tavily
   [ ] Ask Catalyst to search the web for "Rust 1.95 release notes" and confirm
       search_query returns results.
   [ ] Ask it to open one returned result and summarize the page.
   [ ] Ask it to find the word "Cargo" in the opened result.

4. Local Windows tools and sandbox
   [ ] Ask Catalyst to read windows-read-smoke.txt in the acceptance workspace.
   [ ] Ask Catalyst to create and then modify a file in the acceptance workspace
       after the expected approval.
   [ ] Complete Windows sandbox setup if prompted.
   [ ] Confirm any expected administrator consent prompt succeeds.
   [ ] Run another sandboxed command and confirm both sibling helper executables
       are found.

Diagnostics
-----------
To write a plaintext TUI log for a reproduction:

  .\catalyst-codex.exe -C $workspace -c 'log_dir="./catalyst-log"'

Include the artifact commit SHA, Windows version, terminal name, reproduction
steps, and sanitized provider trace ID in a bug report. Do not include API keys.

After recording results and copying any sanitized diagnostics, delete the
disposable workspace:

  Remove-Item -LiteralPath $workspace -Recurse -Force -ErrorAction Stop
