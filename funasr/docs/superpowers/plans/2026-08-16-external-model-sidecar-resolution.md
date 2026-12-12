# External Model Sidecar Resolution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish a FunASR runtime that resolves its Nano sidecar from the installed executable layout, then rebuild Catalyst 0.1.63 with that runtime and recover the preserved meeting recording.

**Architecture:** Keep downloaded model components and installed executables independent. A single platform-aware helper derives the Nano sidecar from the actual FunASR executable; process creation failures are terminal, while disconnects after a successful launch retain retry behavior. Workbench consumes the newly signed runtime through its existing release lock and vendor preparation flow.

**Tech Stack:** C++20, CMake/CTest, PowerShell 7, GitHub Releases/Actions, Node.js, Rust/Cargo, Electron Builder.

## Global Constraints

- Keep model files in the external per-user runtime component cache.
- FunASR release archives must not contain a `models/` directory or model manifest.
- Resolve executables only from the packaged FunASR layout.
- Preserve existing model, compiler, Node, Rust, Electron, and signing caches.
- Do not delete the captured meeting session or user data.
- Rebuild the Windows desktop as version `0.1.63`.

---

### Task 1: FunASR sidecar resolution regression

**Files:**
- Create: `include/funasr_portable/runtime_paths.hpp`
- Create: `src/runtime_paths.cpp`
- Modify: `CMakeLists.txt`
- Modify: `include/funasr_portable/live_commands.hpp`
- Modify: `include/funasr_portable/serve.hpp`
- Modify: `src/cli.cpp`
- Modify: `src/nano/live_commands.cpp`
- Modify: `src/nano/process_transport.cpp`
- Modify: `src/serve/native_backend.cpp`
- Modify: `src/serve/stdio_server.cpp`
- Modify: `scripts/build-package.ps1`
- Modify: `scripts/build-package-macos.sh`
- Modify: `scripts/funasr_release.py`
- Test: `tests/test_config_manifest.cpp`
- Test: `tests/test_nano_pipeline.cpp`
- Test: `tests/test_serve_integration.cpp`
- Test: `scripts/tests/test_funasr_release.py`

**Interfaces:**
- Produces: `portable::nano_sidecar_executable(const std::filesystem::path&) -> std::filesystem::path`.
- Produces: missing or unlaunchable sidecar failures as `NanoFatalTransportError`.
- Consumes: the existing FunASR executable path and external `models_dir`.

- [x] **Step 1: Preserve and audit the cache-warm checkout**

Continue in `D:/catalyst-source/catalyst-funasr-runtime-private` so its `out/`, `.deps/`,
vcpkg, and signing caches remain available. Record the staged diff and commit only the
files listed by this plan; do not alter the independent benchmark worktree.

- [x] **Step 2: Add only the path and fatal-error regression tests**

Add assertions that Windows resolves `bin/nano/catalyst-funasr-nano-sidecar.exe`, macOS resolves the sibling `funasr-nano-sidecar`, the result never derives from external models, and a missing sidecar throws `NanoFatalTransportError`.

- [x] **Step 3: Run the focused tests RED**

Run:

```powershell
cmake --build --preset windows-debug --target funasr_portable_tests test_nano_pipeline --config Debug
ctest --test-dir out/build/windows-debug -C Debug -R "config_manifest|nano_pipeline" --output-on-failure
```

Expected: compilation or assertion failure because the helper does not exist and missing sidecars are ordinary retryable errors.

- [x] **Step 4: Implement the minimum executable-relative resolution**

Add the helper to the core sources, pass the resolved path through CLI recovery/finalization and native backend construction, and classify locate/launch failures as `NanoFatalTransportError`.

- [x] **Step 5: Add release-contract tests RED, then remove bundled models**

Add Windows and macOS package tests that require runtime archives to omit every
`models/` entry while retaining config, executable, sidecar, libraries, and licenses.
Run `python -m unittest scripts.tests.test_funasr_release` and confirm it fails against
the current model-bundling scripts. Remove model staging from both platform packagers,
remove `models/manifest.json` from the required runtime file contract, and make
`verify_package_tree` reject bundled model directories.

- [x] **Step 6: Run focused and full tests GREEN**

Run:

```powershell
cmake --build --preset windows-debug --config Debug
ctest --test-dir out/build/windows-debug -C Debug -R "config_manifest|nano_pipeline|serve_integration|live_finish|live_recovery" --output-on-failure
ctest --test-dir out/build/windows-debug -C Debug --output-on-failure
python -m unittest scripts.tests.test_funasr_release
```

Expected: zero failed tests.

- [ ] **Step 7: Commit and push the FunASR fix**

Commit only the reviewed source/tests/plan with message `fix(runtime): resolve Nano sidecar from executable`, then push `fix/external-model-sidecar-resolution` and merge it to `main` through the repository's normal protected-branch path.

### Task 2: Publish and verify FunASR `v0.1.0-rc.15`

**Files:**
- Generated: `dist/funasr-runtime-windows-x64-0.1.0-rc.15.zip`
- Generated: `dist/funasr-release-manifest-windows-x64.json`
- Generated by CI: `funasr-runtime-darwin-arm64-0.1.0-rc.15.tar.gz`
- Generated by CI: `funasr-release-manifest-darwin-arm64.json`
- Generated by signing workflow: `funasr-release-manifest-windows-x64.sig.json`

**Interfaces:**
- Produces: immutable GitHub release assets and asset metadata for Workbench's lock.
- Consumes: the clean merged FunASR release commit.

- [ ] **Step 1: Build and verify the Windows runtime from the clean release commit**

Run:

```powershell
pwsh -NoProfile -File scripts/build-package.ps1 -Platform windows-x64 -Version 0.1.0-rc.15
python scripts/funasr_release.py verify --archive dist/funasr-runtime-windows-x64-0.1.0-rc.15.zip --manifest dist/funasr-release-manifest-windows-x64.json
```

Expected: archive verification succeeds, contains both `bin/catalyst-funasr.exe` and
`bin/nano/catalyst-funasr-nano-sidecar.exe` with valid signatures, and contains no
`models/` entries. The archive is hundreds of megabytes smaller than rc.14.

- [ ] **Step 2: Prove the original meeting can finish with the new runtime**

Copy the preserved session to a diagnostic directory and run `finish-live --m4a --jsonl-events` against the copied session and existing model component. Expected: exit code 0, non-empty transcript/segments, `sidecar_acked_sample` and `vad_consumed_sample` reach `captured_end_sample`, and no process remains spinning.

- [ ] **Step 3: Publish both platform assets and sign the Windows manifest**

Create prerelease tag `v0.1.0-rc.15`, upload verified Windows assets, run the formal macOS package workflow for the same source revision, upload its verified assets, then run `sign-release-manifest.yml` for the Windows manifest.

- [ ] **Step 4: Re-download and independently verify release assets**

Compare GitHub asset lengths/SHA-256 values with local manifests and verify the Windows signature with the existing release public key.

### Task 3: Rebuild and smoke-test Catalyst 0.1.63

**Files:**
- Modify: `runtime/funasr-release.lock.json`
- Generated: `apps/desktop/vendor/catalyst/windows-x64/funasr/**`
- Generated: `apps/desktop/out/Catalyst-Preview-0.1.63-x64-setup.exe`
- Generated: `apps/desktop/out/Catalyst-Preview-0.1.63-x64-setup.exe.blockmap`
- Generated: `apps/desktop/out/latest.yml`

**Interfaces:**
- Consumes: verified `v0.1.0-rc.15` assets.
- Produces: signed Catalyst 0.1.63 installer and updater metadata.

- [ ] **Step 1: Update the Windows and macOS FunASR lock entries**

Set release tag/version/source revision and exact GitHub asset URLs, names, lengths, and SHA-256 values. Run the release lock and vendor-state tests before materializing vendor files.

- [ ] **Step 2: Prepare vendor files from the verified lock**

Use `scripts/prepare-electron-vendor.mjs` from the existing cache-warm Workbench hotfix
worktree; reject old runtime code whose digest does not match the new lock while reusing
the already verified external model component. Confirm the resolved sidecar path exists
below the FunASR executable.

- [ ] **Step 3: Run Workbench release verification**

Run the focused desktop runtime, vendor layout, packaged Catalyst, and release-input tests, then Rust and desktop builds required by the existing release script.

- [ ] **Step 4: Build and sign Catalyst 0.1.63 locally**

Use the existing local Windows release command with cached dependencies. Before signing, ensure no process holds files under `apps/desktop/out`; after signing, verify the installer Authenticode status, `latest.yml` version, artifact sizes, and SHA-512 references.

- [ ] **Step 5: Install, launch, and verify the user-visible workflow**

Close the currently stuck Catalyst process without deleting user data, install the rebuilt 0.1.63, launch it, verify startup reaches the main UI, recover/finalize the preserved meeting, and record fresh evidence that transcript text is visible and the meeting leaves `finalizing`.

- [ ] **Step 6: Hand off artifacts**

Report absolute paths and hashes for the installer, blockmap, and `latest.yml`, plus the FunASR and Workbench commit IDs and the recovered meeting result.
