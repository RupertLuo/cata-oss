# FunASR macOS arm64 Internal Release Contract

This runbook publishes the FunASR Runtime used by the internal Catalyst
Workbench macOS Apple Silicon package. It is deliberately independent from the
main Catalyst Runtime release and is locked by its own release manifest.

## Release scope

The `0.1.0-rc.2` candidate contains:

- the arm64 `funasr` Runtime executable;
- the arm64 `funasr-nano-sidecar` executable;
- all non-system dynamic libraries resolved through package-local
  `@loader_path` locations;
- the FunASR Nano, VAD, tokenizer, and CAM++ model files with a verified model
  manifest;
- the production configuration and third-party notices.

The candidate is ad-hoc signed for internal distribution. It is not Developer
ID signed or notarized and must remain a GitHub prerelease. Windows x64 release
asset generation, verification, signing, and Workbench bundling remain TODO.

## Required GitHub release assets

Upload exactly these two assets to prerelease tag `v0.1.0-rc.2`:

```text
funasr-runtime-darwin-arm64-0.1.0-rc.2.tar.gz
funasr-release-manifest-darwin-arm64.json
```

The manifest is schema version 1 and locks the release version, source commit,
platform, package root, archive byte length and SHA-256, and the byte length and
SHA-256 of every regular package file. The verifier rejects unsafe archive
paths, escaping links, extra roots, and any inventory difference.

## Build and acceptance

Run from a clean checkout of the release commit:

```bash
cmake --preset macos-release \
  -DFUNASR_BUILD_NANO_SIDECAR=ON \
  -DCMAKE_PREFIX_PATH=/Users/luoruipu/homebrew \
  -DPKG_CONFIG_EXECUTABLE=/Users/luoruipu/homebrew/bin/pkg-config
cmake --build --preset macos-release -j4
ctest --test-dir out/build/macos-release --output-on-failure
bash scripts/build-package-macos.sh --version 0.1.0-rc.2
python3 scripts/funasr_release.py verify \
  --archive artifacts/funasr-runtime-darwin-arm64-0.1.0-rc.2.tar.gz \
  --manifest artifacts/funasr-release-manifest-darwin-arm64.json
```

Inspect native containment before upload:

```bash
file artifacts/funasr-portable-mac-arm64/funasr \
  artifacts/funasr-portable-mac-arm64/funasr-nano-sidecar
find artifacts/funasr-portable-mac-arm64 -type f -name '*.dylib' -print0 |
  xargs -0 -n1 otool -L
otool -L artifacts/funasr-portable-mac-arm64/funasr
otool -L artifacts/funasr-portable-mac-arm64/funasr-nano-sidecar
```

Both executables and every bundled dynamic library must be arm64 Mach-O. Every
non-system dependency must resolve within the package through `@loader_path`.

## Publication and independent verification

Create the prerelease without overwriting an existing asset. Download both
assets into a new temporary directory and rerun the verifier against the
downloaded files. Workbench may update its FunASR lock only to that independently
verified manifest and must stage the exact verified tree into its packaged
resources.

The Workbench development launcher must continue to use its isolated
worktree-and-Runtime-content-ID `CODEX_HOME`; this release does not authorize
using shared `~/.catalyst` or `~/.codex` data.
