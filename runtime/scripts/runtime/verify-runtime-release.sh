#!/bin/sh
set -eu

# Reject private-skills.bundle, skill-keys, and any private key material.
root=''
platform=''
allow_unsigned=0
bundled_only=0
desktop_bundled=0
validate_compatibility_only=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --root) root=$2; shift 2 ;;
    --platform) platform=$2; shift 2 ;;
    --allow-unsigned-internal) allow_unsigned=1; shift ;;
    --bundled-only) bundled_only=1; shift ;;
    --desktop-bundled) desktop_bundled=1; shift ;;
    --validate-compatibility-only) validate_compatibility_only=1; shift ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done
[ "$bundled_only" -ne 1 ] || [ "$desktop_bundled" -ne 1 ] || { printf '%s\n' '--bundled-only and --desktop-bundled are mutually exclusive' >&2; exit 2; }
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$script_dir/release-compatibility.sh"
load_release_compatibility "$script_dir/release-compatibility.json"
[ "$validate_compatibility_only" -ne 1 ] || exit 0
[ -n "$root" ] || { printf '%s\n' '--root is required' >&2; exit 2; }
root=$(cd -- "$root" && pwd)

bundled_artifact=$((bundled_only || desktop_bundled))
node --input-type=module - "$root" "$platform" "$allow_unsigned" "$release_private_skill_bundle_format" "$release_runtime_private_protocol_version" "$bundled_artifact" "$desktop_bundled" <<'NODE'
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

const [root, expectedPlatform, allowUnsigned, bundleFormatText, privateProtocolText, bundledOnlyText, desktopBundledText] = process.argv.slice(2);
const bundleFormat = Number(bundleFormatText);
const privateProtocolVersion = Number(privateProtocolText);
const bundledOnly = bundledOnlyText === "1";
const desktopBundled = desktopBundledText === "1";
const manifestName = bundledOnly ? "bundled-runtime-manifest.json" : "runtime-manifest.json";
const manifestBytes = readFileSync(join(root, manifestName));
const text = manifestBytes.toString("utf8");
if (!text.endsWith("\n") || text.includes("\r")) throw new Error("non-canonical Runtime manifest");
const manifest = JSON.parse(text);
if (bundledOnly) {
  const expectedKeys = ["artifactClass", "catalystPackageVersion", "codexRevision", "files", "platform", "privateProtocolVersion", "protocolSchemaDigest", "schemaVersion", "sourceCommit"];
  if (Object.keys(manifest).sort().join("\n") !== expectedKeys.join("\n")) throw new Error("unsupported bundled Runtime manifest schema");
  if (manifest.schemaVersion !== 1 || manifest.artifactClass !== "desktop-bundled-runtime" || manifest.privateProtocolVersion !== privateProtocolVersion) throw new Error("unsupported bundled Runtime manifest");
  for (const field of ["sourceCommit", "codexRevision"]) if (!/^[0-9a-f]{40}$/.test(manifest[field])) throw new Error(`invalid bundled Runtime ${field}`);
  if (!/^[0-9a-f]{64}$/.test(manifest.protocolSchemaDigest)) throw new Error("invalid bundled Runtime protocolSchemaDigest");
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(manifest.catalystPackageVersion)) throw new Error("invalid bundled Runtime catalystPackageVersion");
} else if (manifest.schemaVersion !== 1 || manifest.privateSkillBundleFormat !== bundleFormat || manifest.privateProtocolVersion !== privateProtocolVersion) {
  throw new Error("unsupported Runtime manifest");
}
if (expectedPlatform && manifest.platform !== expectedPlatform) throw new Error("Runtime platform mismatch");
const files = [];
function walk(dir) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`symbolic link is forbidden in Runtime release: ${relative(root, path).split(sep).join("/")}`);
    if (stat.isDirectory()) walk(path); else files.push(path);
  }
}
walk(root);
const actual = files.map((path) => relative(root, path).split(sep).join("/"))
  .filter((path) => path !== manifestName && path !== "runtime-manifest.sig").sort();
const declared = new Map();
let previousPath = "";
for (const entry of manifest.files) {
  if (bundledOnly && Object.keys(entry).sort().join("\n") !== "length\npath\nsha256") throw new Error("unsupported bundled Runtime file record");
  if (entry.path.startsWith("/") || entry.path.split("/").includes("..") || declared.has(entry.path)) throw new Error("unsafe Runtime path");
  if (bundledOnly && previousPath && entry.path <= previousPath) throw new Error("bundled Runtime files must be sorted");
  if (!Number.isSafeInteger(entry.length) || entry.length < 0 || !/^[0-9a-f]{64}$/.test(entry.sha256)) throw new Error(`invalid Runtime file record: ${entry.path}`);
  const path = join(root, entry.path);
  const bytes = readFileSync(path);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== entry.length || digest !== entry.sha256) throw new Error(`Runtime integrity mismatch: ${entry.path}`);
  declared.set(entry.path, true);
  previousPath = entry.path;
}
if (actual.join("\n") !== [...declared.keys()].sort().join("\n")) throw new Error("Runtime file set mismatch");
for (const path of actual) {
  if (/private-skills\.bundle|skill-keys|private key/i.test(path)) throw new Error(`forbidden Runtime asset: ${path}`);
}
const protocol = JSON.parse(readFileSync(join(root, "protocol/manifest.json"), "utf8"));
if (protocol.privateProtocolVersion !== privateProtocolVersion) throw new Error("unsupported Runtime manifest");
if (protocol.codexRevision !== manifest.codexRevision || protocol.schemaDigest !== manifest.protocolSchemaDigest || protocol.privateProtocolVersion !== manifest.privateProtocolVersion || (bundledOnly && protocol.catalystPackageVersion !== manifest.catalystPackageVersion)) throw new Error("Runtime protocol identity mismatch");
if (bundledOnly) {
  const binaryAllowlist = manifest.platform === "windows-x64"
    ? new Set(["bin/catalyst-app-server.exe", "bin/codex-command-runner.exe", "bin/codex-windows-sandbox-setup.exe"])
    : new Set(["bin/catalyst-app-server"]);
  const externalRoots = /^(?:runtime\/(?:python|node|pandoc|powershell)|funasr)(?:\/|$)/;
  for (const path of actual) {
    if (!desktopBundled && externalRoots.test(path)) throw new Error(`external Runtime component is forbidden in bundled release: ${path}`);
    const allowed = path === "LICENSE-CODEX" || path === "codex-package.json" || path === "provider-catalog.toml" || binaryAllowlist.has(path) || path.startsWith("public-skills/") || path.startsWith("skills/") || path.startsWith("protocol/") || (desktopBundled && (path.startsWith("runtime/") || path.startsWith("codex-path/")));
    if (!allowed) throw new Error(`unexpected bundled Runtime asset: ${path}`);
  }
  for (const path of ["LICENSE-CODEX", "codex-package.json", "provider-catalog.toml", ...binaryAllowlist, "protocol/manifest.json"]) if (!declared.has(path)) throw new Error(`missing bundled Runtime asset: ${path}`);
  if (![...declared.keys()].some((path) => path.startsWith("public-skills/"))) throw new Error("missing bundled Runtime public skills");
  process.exit(0);
}
const required = ["LICENSE-CODEX", "provider-catalog.toml", "bin/catalyst-app-server", "protocol/manifest.json", "runtime/runtime-manifest.json", "runtime/node/bin/node", "runtime/pandoc/pandoc", "runtime/python/bin/python3", "runtime/python/runtime.lock.json", "runtime/python/requirements.lock.txt"];
for (const path of required) if (!declared.has(path)) throw new Error(`missing Runtime asset: ${path}`);
for (const path of [
  "codex-package.json",
  "codex-path/node",
  "codex-path/npm",
  "codex-path/npx",
  "codex-path/corepack",
  "codex-path/python",
  "runtime/node/lib/node_modules/npm/bin/npm-cli.js",
  "runtime/node/lib/node_modules/npm/bin/npx-cli.js",
  "runtime/node/lib/node_modules/corepack/dist/corepack.js",
]) {
  if (!declared.has(path)) throw new Error(`task-shell command launcher is missing: ${path}`);
}
const signature = JSON.parse(readFileSync(join(root, "runtime-manifest.sig"), "utf8"));
if (signature.keyId === "unsigned-internal" && allowUnsigned !== "1") throw new Error("unsigned Runtime Release is not allowed");
NODE

if [ "$bundled_artifact" -eq 1 ]; then
  printf 'Bundled Runtime Release verification passed: %s\n' "$root"
  exit 0
fi

if [ "$(uname -s)" = Darwin ]; then
  sh "$script_dir/prepare-python-runtime.sh" \
    --platform "$platform" \
    --destination "$root/runtime/python" \
    --verify-only
fi

signature_key=$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).keyId" "$root/runtime-manifest.sig")
if [ "$signature_key" != 'unsigned-internal' ]; then
  node "$script_dir/verify-runtime-manifest-signature.mjs" \
    --manifest "$root/runtime-manifest.json" \
    --signature "$root/runtime-manifest.sig" \
    --public-key "$script_dir/../../config/private-skills/skills-release-root-2026-01.pem" \
    --key-id runtime-release-root-2026-01
fi
printf 'Runtime Release verification passed: %s\n' "$root"
