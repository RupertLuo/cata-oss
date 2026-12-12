#!/bin/sh
set -eu

usage() {
  printf '%s\n' 'usage: build-runtime-release.sh --platform darwin-arm64|darwin-x64 --version <version> --output <path> [--signing-identity <name>] [--allow-unsigned-internal] [--bundled-only|--desktop-bundled] [--dry-run] [--validate-compatibility-only]' >&2
  exit 2
}

platform=''
version=''
output=''
signing_identity=${APPLE_SIGNING_IDENTITY:-}
allow_unsigned=0
bundled_only=0
desktop_bundled=0
dry_run=0
validate_compatibility_only=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --platform) platform=$2; shift 2 ;;
    --version) version=$2; shift 2 ;;
    --output) output=$2; shift 2 ;;
    --signing-identity) signing_identity=$2; shift 2 ;;
    --allow-unsigned-internal) allow_unsigned=1; shift ;;
    --bundled-only) bundled_only=1; shift ;;
    --desktop-bundled) desktop_bundled=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    --validate-compatibility-only) validate_compatibility_only=1; shift ;;
    *) usage ;;
  esac
done
[ "$bundled_only" -ne 1 ] || [ "$desktop_bundled" -ne 1 ] || { printf '%s\n' '--bundled-only and --desktop-bundled are mutually exclusive' >&2; exit 2; }
bundled_artifact=$((bundled_only || desktop_bundled))
[ -n "$platform" ] && [ -n "$version" ] && [ -n "$output" ] || usage
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$script_dir/release-compatibility.sh"
load_release_compatibility "$script_dir/release-compatibility.json"
[ "$validate_compatibility_only" -ne 1 ] || exit 0
if [ "$dry_run" -eq 1 ]; then
  if [ "$bundled_only" -eq 1 ]; then
    printf '%s\n' \
      'cargo build --locked --release -p catalyst-app-server --bin catalyst-app-server' \
      'bin/catalyst-app-server' \
      'LICENSE-CODEX' \
      'provider-catalog.toml' \
      'codex-package.json' \
      'public-skills/**' \
      'protocol/**' \
      'bundled-runtime-manifest.json'
  elif [ "$desktop_bundled" -eq 1 ]; then
    printf '%s\n' \
      'cargo build --locked --release -p catalyst-app-server --bin catalyst-app-server' \
      'bin/catalyst-app-server' \
      'provider-catalog.toml' \
      'runtime/node/bin/node' \
      'runtime/pandoc/pandoc' \
      'runtime/python/bin/python3' \
      'bundled-runtime-manifest.json'
  else
    printf '%s\n' \
      'cargo build --locked --release -p catalyst-app-server --bin catalyst-app-server' \
      'bin/catalyst-app-server' \
      'provider-catalog.toml' \
      'runtime/node/bin/node' \
      'runtime/pandoc/pandoc' \
      'runtime/python/bin/python3' \
      'protocol/manifest.json' \
      'runtime-manifest.json' \
      'runtime-manifest.sig'
  fi
  exit 0
fi
[ "$(uname -s)" = Darwin ] || { printf '%s\n' 'macOS Runtime Release requires macOS' >&2; exit 1; }
host_arch=$(uname -m)
case "$host_arch" in arm64|aarch64) host_platform=darwin-arm64 ;; x86_64|amd64) host_platform=darwin-x64 ;; *) printf 'unsupported architecture: %s\n' "$host_arch" >&2; exit 1 ;; esac
[ "$platform" = "$host_platform" ] || { printf 'host architecture %s cannot build %s\n' "$host_arch" "$platform" >&2; exit 1; }

repo_root=$(CDPATH= cd -- "$script_dir/../.." && pwd)
codex_root=$(CDPATH= cd -- "$repo_root/../codex" && pwd)
arch=${platform#darwin-}
[ "$arch" != x64 ] || rust_arch=x86_64
[ "$arch" != arm64 ] || rust_arch=aarch64
cargo_target_dir=${CARGO_TARGET_DIR:-"$repo_root/target"}
runtime_cache_dir=${CATALYST_DOCUMENT_RUNTIME_CACHE_DIR:-"$cargo_target_dir/document-runtime-cache"}
[ ! -L "$cargo_target_dir" ] || { printf 'Cargo target directory must not be a symbolic link: %s\n' "$cargo_target_dir" >&2; exit 1; }
[ ! -L "$runtime_cache_dir" ] || { printf 'Runtime cache directory must not be a symbolic link: %s\n' "$runtime_cache_dir" >&2; exit 1; }
mkdir -p "$cargo_target_dir" "$runtime_cache_dir"

(cd "$repo_root" && cargo build --locked --release --target-dir "$cargo_target_dir" -p catalyst-app-server --bin catalyst-app-server)
app_server="$cargo_target_dir/release/catalyst-app-server"
[ -x "$app_server" ] || { printf '%s\n' 'App Server output is missing' >&2; exit 1; }

parent=$(dirname -- "$output")
mkdir -p "$parent"
stage=$(mktemp -d "$parent/.runtime-incoming.XXXXXX")
cleanup() { rm -rf -- "$stage"; }
trap cleanup EXIT HUP INT TERM
mkdir -p "$stage/bin"
cp "$app_server" "$stage/bin/catalyst-app-server"
cp "$codex_root/LICENSE" "$stage/LICENSE-CODEX"
cp "$repo_root/example.toml" "$stage/provider-catalog.toml"
mkdir -p "$stage/codex-path"
printf '%s\n' '{}' > "$stage/codex-package.json"
if [ "$bundled_only" -ne 1 ]; then
  printf '%s\n' '#!/bin/sh' 'exec "$(dirname -- "$0")/../runtime/node/bin/node" "$@"' > "$stage/codex-path/node"
  printf '%s\n' '#!/bin/sh' 'exec "$(dirname -- "$0")/../runtime/node/bin/node" "$(dirname -- "$0")/../runtime/node/lib/node_modules/npm/bin/npm-cli.js" "$@"' > "$stage/codex-path/npm"
  printf '%s\n' '#!/bin/sh' 'exec "$(dirname -- "$0")/../runtime/node/bin/node" "$(dirname -- "$0")/../runtime/node/lib/node_modules/npm/bin/npx-cli.js" "$@"' > "$stage/codex-path/npx"
  printf '%s\n' '#!/bin/sh' 'exec "$(dirname -- "$0")/../runtime/node/bin/node" "$(dirname -- "$0")/../runtime/node/lib/node_modules/corepack/dist/corepack.js" "$@"' > "$stage/codex-path/corepack"
  printf '%s\n' '#!/bin/sh' 'exec "$(dirname -- "$0")/../runtime/python/bin/python3" "$@"' > "$stage/codex-path/python"
  chmod 755 "$stage/codex-path/node" "$stage/codex-path/npm" "$stage/codex-path/npx" "$stage/codex-path/corepack" "$stage/codex-path/python"
  "$repo_root/scripts/macos/prepare-document-runtime.sh" \
    --destination "$stage/runtime" \
    --arch "$arch" \
    --cache-dir "$runtime_cache_dir/document"
  sh "$repo_root/scripts/runtime/prepare-python-runtime.sh" \
    --platform "$platform" \
    --destination "$stage/runtime/python" \
    --cache-dir "$runtime_cache_dir/python"
  node "$script_dir/materialize-runtime-symlinks.mjs" "$stage/runtime"
else
  rmdir "$stage/codex-path"
fi
# Public Skills ride along as an asset rather than being compiled in: they are tens of megabytes of
# mostly media, and embedding them would put that in every binary and make editing one a reason to
# cut a new App Server. The App Server unpacks this into `$CODEX_HOME/skills` on startup.
if [ -d "$repo_root/public-skills" ]; then
  mkdir -p "$stage/public-skills"
  cp -R "$repo_root/public-skills/." "$stage/public-skills/"
fi
# Open-source plaintext built-in Skills ride along as unencrypted assets under `skills/`.
if [ -d "$repo_root/skills" ] && [ -f "$repo_root/skills/catalog.toml" ]; then
  mkdir -p "$stage/skills"
  cp -R "$repo_root/skills/." "$stage/skills/"
fi
"$stage/bin/catalyst-app-server" generate-json-schema --out "$stage/protocol"

if [ "$bundled_artifact" -eq 1 ]; then
  : # The final Desktop code signature protects bundled output; do not sign or verify it twice here.
elif [ -n "$signing_identity" ]; then
  # What the desktop release actually requires of a nested binary: a Developer ID signature, a
  # secure timestamp and the hardened runtime. It is NOT separately notarized — Apple staples a
  # ticket to bundles, disk images and packages, never to a bare Mach-O executable, and the outer
  # .app's notarization is what covers everything vendored inside it.
  codesign --force --options runtime --timestamp --sign "$signing_identity" "$stage/bin/catalyst-app-server"
  codesign -d --verbose=4 "$stage/bin/catalyst-app-server" 2>&1 \
    | grep -q '^Authority=Developer ID Application:' \
    || { printf '%s\n' 'App Server did not end up Developer ID signed' >&2; exit 1; }
elif [ "$allow_unsigned" -eq 1 ]; then
  codesign --force --sign - "$stage/bin/catalyst-app-server"
else
  codesign --verify --deep --strict "$stage/bin/catalyst-app-server"
  xcrun stapler validate "$stage/bin/catalyst-app-server"
fi
[ "$bundled_artifact" -eq 1 ] || codesign --verify --deep --strict "$stage/bin/catalyst-app-server"

source_commit=$(git -C "$repo_root" rev-parse HEAD 2>/dev/null || printf '%s' '6f34b89c75f9065cfad8b38673c13d120579bc16')
codex_revision=$(if [ -f "$codex_root/CODEX_REVISION" ]; then tr -d '\r\n' < "$codex_root/CODEX_REVISION"; else git -C "$codex_root" rev-parse HEAD; fi)
node --input-type=module - "$stage" "$version" "$platform" "$source_commit" "$codex_revision" "$release_private_skill_bundle_format" "$release_runtime_private_protocol_version" "$bundled_artifact" <<'NODE'
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
const [root, runtimeVersion, platform, sourceCommit, codexRevision, bundleFormatText, privateProtocolText, bundledOnlyText] = process.argv.slice(2);
const bundleFormat = Number(bundleFormatText);
const privateProtocolVersion = Number(privateProtocolText);
const bundledOnly = bundledOnlyText === "1";
const paths = [];
function walk(dir) { for (const name of readdirSync(dir).sort()) { const path = join(dir, name); statSync(path).isDirectory() ? walk(path) : paths.push(path); } }
walk(root);
const files = paths.map((path) => { const bytes = readFileSync(path); return { path: relative(root, path).split(sep).join("/"), length: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }; })
  .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
const protocol = JSON.parse(readFileSync(join(root, "protocol/manifest.json"), "utf8"));
if (protocol.privateProtocolVersion !== privateProtocolVersion) throw new Error("unsupported Runtime private protocol");
const manifest = bundledOnly
  ? { schemaVersion: 1, artifactClass: "desktop-bundled-runtime", platform, sourceCommit, codexRevision, catalystPackageVersion: protocol.catalystPackageVersion, privateProtocolVersion, protocolSchemaDigest: protocol.schemaDigest, files }
  : { schemaVersion: 1, runtimeVersion, platform, createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), sourceCommit, codexRevision, privateSkillBundleFormat: bundleFormat, privateProtocolVersion, protocolSchemaDigest: protocol.schemaDigest, files };
const manifestName = bundledOnly ? "bundled-runtime-manifest.json" : "runtime-manifest.json";
writeFileSync(join(root, manifestName), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
NODE

if [ "$bundled_only" -eq 1 ]; then
  "$script_dir/verify-runtime-release.sh" --root "$stage" --platform "$platform" --bundled-only
elif [ "$desktop_bundled" -eq 1 ]; then
  "$script_dir/verify-runtime-release.sh" --root "$stage" --platform "$platform" --desktop-bundled
elif [ -n "${CATALYST_RUNTIME_SIGNING_PRIVATE_KEY:-${CATALYST_SKILL_SIGNING_PRIVATE_KEY:-}}" ]; then
  node "$script_dir/sign-runtime-manifest.mjs" --manifest "$stage/runtime-manifest.json" --signature-out "$stage/runtime-manifest.sig" --key-id runtime-release-root-2026-01
elif [ "$allow_unsigned" -eq 1 ]; then
  printf '%s\n' '{"keyId":"unsigned-internal","signature":null}' > "$stage/runtime-manifest.sig"
else
  printf '%s\n' 'CATALYST_RUNTIME_SIGNING_PRIVATE_KEY is required' >&2
  exit 1
fi
if [ "$bundled_artifact" -ne 1 ]; then
  if [ "$allow_unsigned" -eq 1 ]; then
    "$script_dir/verify-runtime-release.sh" --root "$stage" --platform "$platform" --allow-unsigned-internal
  else
    "$script_dir/verify-runtime-release.sh" --root "$stage" --platform "$platform"
  fi
fi
rm -rf -- "$output"
mv "$stage" "$output"
trap - EXIT HUP INT TERM
printf 'RUNTIME_RELEASE=%s\n' "$output"
