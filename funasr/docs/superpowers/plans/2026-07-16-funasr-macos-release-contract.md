# FunASR macOS Release Contract Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish a reproducible, hash-pinned FunASR macOS arm64 prerelease that Workbench can verify and bundle.

**Architecture:** A Python standard-library release tool verifies the staged portable tree, builds a deterministic release manifest, and verifies the final archive. The existing macOS package script remains responsible for native layout and invokes the release tool only after all binaries, models, libraries, configuration, and notices are staged.

**Tech Stack:** Bash, Python 3 standard library, CMake/CTest, macOS `file`/`otool`, SHA-256, GitHub Releases.

---

### Task 1: Canonical release manifest

**Files:**
- Create: `scripts/funasr_release.py`
- Create: `scripts/tests/test_funasr_release.py`

- [ ] **Step 1: Write failing manifest tests**

Create fixtures with a package root containing `funasr`, `funasr-nano-sidecar`, `config.json`, `models/manifest.json`, `lib/`, and `licenses/`. Assert `build_manifest()` returns schema version 1, release version, source commit, `darwin-arm64`, package root, archive name, archive length/hash, and a sorted file inventory. Assert missing required files and model hash mismatches raise `ReleaseValidationError`.

- [ ] **Step 2: Run the tests and observe failure**

Run: `python3 -m unittest scripts.tests.test_funasr_release -v`

Expected: FAIL because `scripts.funasr_release` does not exist.

- [ ] **Step 3: Implement manifest construction**

Implement these public boundaries:

```python
class ReleaseValidationError(ValueError):
    pass

def verify_package_tree(package_root: Path, platform: str) -> list[dict]: ...
def build_manifest(*, package_root: Path, archive: Path, version: str,
                   source_commit: str, platform: str) -> dict: ...
def write_manifest(manifest: dict, destination: Path) -> None: ...
```

Inventory every regular file with POSIX relative path, byte length, and SHA-256. Reject symlinks that resolve outside the package root. Require `darwin-arm64`, the two executables, configuration, model manifest, required model files, native libraries, and license notices. Recompute every entry in `models/manifest.json` and reject a length or digest mismatch.

- [ ] **Step 4: Run the manifest tests**

Run: `python3 -m unittest scripts.tests.test_funasr_release -v`

Expected: PASS.

- [ ] **Step 5: Commit the manifest boundary**

```bash
git add scripts/funasr_release.py scripts/tests/test_funasr_release.py
git commit -m "build: define FunASR release manifest"
```

### Task 2: Archive and native package verification

**Files:**
- Modify: `scripts/funasr_release.py`
- Modify: `scripts/tests/test_funasr_release.py`
- Modify: `scripts/build-package-macos.sh`

- [ ] **Step 1: Write failing archive validation tests**

Add tests proving `verify_archive()` rejects an absolute entry, `..` traversal, an escaping symlink, multiple package roots, an archive size mismatch, and an archive SHA-256 mismatch. Add a successful round-trip fixture.

- [ ] **Step 2: Run the focused tests and observe failure**

Run: `python3 -m unittest scripts.tests.test_funasr_release.FunAsrArchiveTests -v`

Expected: FAIL because `verify_archive` is absent.

- [ ] **Step 3: Implement archive verification and CLI**

Add:

```python
def verify_archive(*, archive: Path, manifest: dict) -> None: ...

def main(argv: Sequence[str] | None = None) -> int:
    # build --package-root ... --archive ... --version ... --source-commit ...
    # verify --archive ... --manifest ...
    ...
```

Use `tarfile` only after validating every member name and link target. Require one locked package root and compare the extracted file inventory to the manifest.

- [ ] **Step 4: Make the package script produce release assets**

Add `--version <semver-prerelease>` parsing to `scripts/build-package-macos.sh`. After native staging, create `artifacts/funasr-runtime-darwin-arm64-<version>.tar.gz`, then run:

```bash
python3 scripts/funasr_release.py build \
  --package-root artifacts/funasr-portable-mac-arm64 \
  --archive "artifacts/funasr-runtime-darwin-arm64-${version}.tar.gz" \
  --version "$version" \
  --source-commit "$(git rev-parse HEAD)" \
  --platform darwin-arm64 \
  --output artifacts/funasr-release-manifest-darwin-arm64.json
python3 scripts/funasr_release.py verify \
  --archive "artifacts/funasr-runtime-darwin-arm64-${version}.tar.gz" \
  --manifest artifacts/funasr-release-manifest-darwin-arm64.json
```

- [ ] **Step 5: Run release-tool tests**

Run: `python3 -m unittest discover -s scripts/tests -p 'test_*.py' -v`

Expected: PASS.

- [ ] **Step 6: Commit archive verification**

```bash
git add scripts/funasr_release.py scripts/tests/test_funasr_release.py scripts/build-package-macos.sh
git commit -m "build: verify FunASR macOS release assets"
```

### Task 3: Release runbook and macOS acceptance

**Files:**
- Modify: `README.md`
- Create: `docs/releases/2026-07-16-macos-arm64-internal-release.md`

- [ ] **Step 1: Document the exact internal release contract**

Record that this release is macOS arm64 and ad-hoc signed, list both required asset names, and state that Developer ID/notarization and Windows x64 remain incomplete. Remove the obsolete macOS “in development” and model-preparation placeholder from `README.md`.

- [ ] **Step 2: Run the complete native verification**

Run:

```bash
cmake --preset macos-release -DFUNASR_BUILD_NANO_SIDECAR=ON
cmake --build --preset macos-release -j4
ctest --test-dir out/build/macos-release --output-on-failure
bash scripts/build-package-macos.sh --version 0.1.0-rc.2
python3 scripts/funasr_release.py verify \
  --archive artifacts/funasr-runtime-darwin-arm64-0.1.0-rc.2.tar.gz \
  --manifest artifacts/funasr-release-manifest-darwin-arm64.json
```

Expected: all CTest tests pass and the release verifier exits 0.

- [ ] **Step 3: Inspect native containment**

Run `file` on both executables and `otool -L` on both executables and every dylib. Expected: arm64 Mach-O; every non-system dependency resolves through `@loader_path` inside the package.

- [ ] **Step 4: Commit the release documentation**

```bash
git add README.md docs/releases/2026-07-16-macos-arm64-internal-release.md
git commit -m "docs: hand off FunASR macOS internal release"
```

- [ ] **Step 5: Merge and publish after verification**

Merge the branch into `main`, rerun Tasks 2–3 verification from `main`, push `main`, create prerelease tag `v0.1.0-rc.2`, upload the archive and manifest without `--clobber`, download both to a new temporary directory, and rerun `funasr_release.py verify` against the downloads.
