# FunASR Runtime `v0.1.0-rc.3` Meeting Capture Fix

This runbook publishes the macOS Apple Silicon Runtime that filters
near-digital-silence before FunASR Nano decoding. The code-change provenance is
commit `cc5b1fbd1d280af9ebd9d1f81aaefcd8b4c007bf`; the release source commit is the
later commit containing this runbook.

## Release contract

- Version: `0.1.0-rc.3`
- Platform: `darwin-arm64`
- Release type: GitHub prerelease
- Archive: `funasr-runtime-darwin-arm64-0.1.0-rc.3.tar.gz`
- Manifest: `funasr-release-manifest-darwin-arm64.json`
- Signal admission boundary: decoder ranges whose maximum absolute PCM16
  sample is `<= 8` produce no `segment.final`; capture progress and drain still
  complete.

Build only from a clean release commit. The base `libfunasr.dylib` may be
reused from the verified rc.2 package because the rc.3 source change is
confined to the Nano sidecar. Before reuse, the rc.2 release verifier must pass
and the library SHA-256 must equal
`518f8ebb4498c137b217bc625f94826bfed095e8b619d04d01b873f48afbf9eb`.

## Build and automated verification

```bash
cmake --preset macos-release \
  -DFUNASR_BUILD_NANO_SIDECAR=ON \
  -DCMAKE_PREFIX_PATH=/Users/luoruipu/homebrew \
  -DPKG_CONFIG_EXECUTABLE=/Users/luoruipu/homebrew/bin/pkg-config
cmake --build --preset macos-release -j4
ctest --test-dir out/build/macos-release --output-on-failure
python3 -m unittest discover -s scripts/tests -p 'test_*.py'
bash scripts/build-package-macos.sh --version 0.1.0-rc.3
python3 scripts/funasr_release.py verify \
  --archive artifacts/funasr-runtime-darwin-arm64-0.1.0-rc.3.tar.gz \
  --manifest artifacts/funasr-release-manifest-darwin-arm64.json
```

Require all tests to pass, including the forced-VAD PCM16 boundary cases and
the dual-track microphone/system case. The manifest `source_commit` must equal
the clean release commit.

## Native containment

```bash
file artifacts/funasr-portable-mac-arm64/funasr \
  artifacts/funasr-portable-mac-arm64/funasr-nano-sidecar
otool -L artifacts/funasr-portable-mac-arm64/funasr
otool -L artifacts/funasr-portable-mac-arm64/funasr-nano-sidecar
find artifacts/funasr-portable-mac-arm64 -type f -name '*.dylib' -print0 |
  xargs -0 -n1 otool -L
```

Both executables and all bundled libraries must be arm64 Mach-O. Every
non-system dependency must resolve inside the package through `@loader_path`.

## Publication and fresh-download verification

Push the exact release commit, confirm the remote branch resolves to it, and
create tag `v0.1.0-rc.3` without overwriting any existing release or asset.
Upload exactly the archive and manifest named above. Download both assets into
a new temporary directory, rerun `funasr_release.py verify`, and require the
downloaded manifest `source_commit` to equal the pushed release commit.

Compute SHA-256 values from the freshly downloaded bytes. Update the Workbench
FunASR lock only from the GitHub asset API metadata and those independently
computed hashes. Then run the Workbench release-lock, development-lock, and
Electron vendor-state tests and stage the exact verified Runtime tree.

No development Core or application server may use shared `~/.catalyst` or
`~/.codex` data during acceptance.
