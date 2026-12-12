import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import {
  assertRuntimeSkillCompatible,
  validateRuntimeLock,
} from "./runtime-release-lock.mjs";
import { validateFunAsrLock } from "./funasr-release.mjs";

const REPOSITORY = "RupertLuo/catalyst-codex-private";
const FUNASR_REPOSITORY = "RupertLuo/catalyst-funasr-runtime-private";
const API_ASSET_PREFIX = `https://api.github.com/repos/${REPOSITORY}/releases/assets/`;
const FUNASR_API_ASSET_PREFIX = `https://api.github.com/repos/${FUNASR_REPOSITORY}/releases/assets/`;
const SHA256 = /^[0-9a-f]{64}$/u;
const GIT_REVISION = /^[0-9a-f]{40}$/u;
const PLATFORMS = ["windows-x64", "darwin-arm64", "darwin-x64"];
const MAX_RELEASE_ASSET_BYTES = 512 * 1024 * 1024;

function fail(message) {
  throw new Error(message);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return fail(`${label} is not valid JSON`);
  }
}

function validateRelease(release, kind) {
  if (!release || typeof release !== "object") fail(`${kind} release metadata is missing`);
  if (release.draft) fail(`${kind} release is still a draft`);
  if (typeof release.tag_name !== "string" || release.tag_name.length === 0) {
    fail(`${kind} release tag is missing`);
  }
  if (!Array.isArray(release.assets)) fail(`${kind} release assets are missing`);
  const names = release.assets.map((asset) => asset?.name);
  if (new Set(names).size !== names.length) fail(`${kind} release contains duplicate asset names`);
}

function assetDigest(asset) {
  const digest = typeof asset?.digest === "string" ? asset.digest : "";
  const match = /^sha256:([0-9a-f]{64})$/u.exec(digest);
  if (!match) fail(`GitHub has not published a valid SHA-256 digest for ${asset?.name ?? "asset"}`);
  return match[1];
}

function assetLock(asset, prefix = API_ASSET_PREFIX, { withName = false } = {}) {
  if (
    !asset
    || typeof asset.name !== "string"
    || typeof asset.url !== "string"
    || !asset.url.startsWith(prefix)
    || !Number.isSafeInteger(asset.size)
    || asset.size <= 0
  ) {
    fail(`invalid GitHub asset metadata for ${asset?.name ?? "asset"}`);
  }
  // The Runtime and Skill locks address assets purely by URL. The FunASR lock also records the
  // name, because its consumer checks the extension before unpacking — so the field is opt-in
  // rather than added everywhere, which would rewrite two locks this change does not touch.
  return withName
    ? { url: asset.url, name: asset.name, length: asset.size, sha256: assetDigest(asset) }
    : { url: asset.url, length: asset.size, sha256: assetDigest(asset) };
}

function requireAsset(release, name) {
  const asset = release.assets.find((candidate) => candidate.name === name);
  if (!asset) fail(`${release.tag_name} is missing ${name}`);
  return asset;
}

async function authenticatedBytes(asset, downloadAsset, prefix = API_ASSET_PREFIX) {
  const bytes = await downloadAsset(asset);
  if (!Buffer.isBuffer(bytes)) fail(`failed to download ${asset.name}`);
  const expected = assetLock(asset, prefix);
  if (bytes.length !== expected.length) fail(`${asset.name} length does not match GitHub metadata`);
  if (sha256(bytes) !== expected.sha256) fail(`${asset.name} digest does not match GitHub metadata`);
  return bytes;
}

function verifyManifestSignature(manifestBytes, signatureBytes, currentLock, label) {
  const document = parseJson(signatureBytes, `${label} signature`);
  if (document.keyId !== currentLock.signingKeyId) {
    fail(`${label} signing key ${document.keyId ?? "<missing>"} is not trusted by the current lock`);
  }
  if (typeof document.signature !== "string" || document.signature.length === 0) {
    fail(`${label} signature is missing`);
  }
  let valid = false;
  try {
    valid = verify(
      null,
      manifestBytes,
      createPublicKey(currentLock.signingPublicKeyPem),
      Buffer.from(document.signature, "base64url"),
    );
  } catch {
    valid = false;
  }
  if (!valid) fail(`${label} manifest signature verification failed`);
}

function validateRuntimeManifest(manifest, platform, releaseTag) {
  const expectedVersion = releaseTag.replace(/^runtime-v/u, "");
  if (
    manifest?.schemaVersion !== 1
    || manifest.runtimeVersion !== expectedVersion
    || manifest.platform !== platform
    || !GIT_REVISION.test(manifest.sourceCommit ?? "")
    || !GIT_REVISION.test(manifest.codexRevision ?? "")
    || !Number.isSafeInteger(manifest.privateSkillBundleFormat)
    || manifest.privateSkillBundleFormat <= 0
    || !Number.isSafeInteger(manifest.privateProtocolVersion)
    || manifest.privateProtocolVersion <= 0
    || !SHA256.test(manifest.protocolSchemaDigest ?? "")
  ) {
    fail(`${platform} Runtime manifest identity is invalid`);
  }
}

export async function buildRuntimeLock({ release, currentLock, platform, downloadAsset }) {
  validateRelease(release, "Runtime");
  validateRuntimeLock(currentLock);

  if (!PLATFORMS.includes(platform)) fail("Runtime platform is unsupported");
  const manifestAsset = requireAsset(release, `runtime-manifest-${platform}.json`);
  const signatureAsset = requireAsset(release, `runtime-manifest-${platform}.sig`);
  const archiveAsset = requireAsset(
    release,
    `catalyst-runtime-${platform}-${release.tag_name.replace(/^runtime-v/u, "")}.zip`,
  );
  await authenticatedBytes(archiveAsset, downloadAsset);
  const manifestBytes = await authenticatedBytes(manifestAsset, downloadAsset);
  const signatureBytes = await authenticatedBytes(signatureAsset, downloadAsset);
  verifyManifestSignature(manifestBytes, signatureBytes, currentLock, `${platform} Runtime`);
  const identity = parseJson(manifestBytes, `${platform} Runtime manifest`);
  validateRuntimeManifest(identity, platform, release.tag_name);

  const catalystPackageVersion = identity.catalystPackageVersion
    ?? currentLock.platforms?.[platform]?.catalystPackageVersion
    ?? identity.runtimeVersion.split("-", 1)[0];
  if (typeof catalystPackageVersion !== "string" || catalystPackageVersion.length === 0) {
    fail("Runtime catalyst package version is missing");
  }

  const nextIdentity = {
    releaseTag: release.tag_name,
    runtimeVersion: identity.runtimeVersion,
    catalystPackageVersion,
    codexRevision: identity.codexRevision,
    privateSkillBundleFormat: identity.privateSkillBundleFormat,
    privateProtocolVersion: identity.privateProtocolVersion,
    protocolSchemaDigest: identity.protocolSchemaDigest,
    sourceCommit: identity.sourceCommit,
    archive: assetLock(archiveAsset),
    manifest: assetLock(manifestAsset),
    signature: assetLock(signatureAsset),
  };
  const currentIdentity = currentLock.platforms[platform];
  if (currentIdentity?.releaseTag === release.tag_name
    && !isDeepStrictEqual(currentIdentity, nextIdentity)) {
    fail("existing Runtime tag has different assets");
  }

  return {
    schemaVersion: 3,
    signingKeyId: currentLock.signingKeyId,
    signingPublicKeyPem: currentLock.signingPublicKeyPem,
    platforms: {
      ...structuredClone(currentLock.platforms ?? {}),
      [platform]: nextIdentity,
    },
  };
}

function validateSkillManifest(manifest, releaseTag) {
  if (
    manifest?.schemaVersion !== 2
    || manifest.releaseId !== releaseTag
    || !Number.isSafeInteger(manifest.releaseSequence)
    || manifest.releaseSequence <= 0
    || !Number.isSafeInteger(manifest.bundleFormatVersion)
    || manifest.bundleFormatVersion <= 0
    || !Number.isSafeInteger(manifest.bundleLength)
    || manifest.bundleLength <= 0
    || !SHA256.test(manifest.bundleSha256 ?? "")
    || !Number.isSafeInteger(manifest.minimumPrivateProtocolVersion)
    || !Number.isSafeInteger(manifest.maximumPrivateProtocolVersion)
    || typeof manifest.minimumAppServerVersion !== "string"
    || typeof manifest.maximumAppServerVersion !== "string"
  ) {
    fail("Skill manifest identity is invalid");
  }
}

export async function buildSkillLock({ release, currentLock, downloadAsset }) {
  validateRelease(release, "Skill");
  // A Skill Release is not signed, so there is no trust root to carry forward.
  // This lock is what authenticates it: the digests recorded here are pinned at
  // release time and verified file by file on every install.
  const expectedNames = [
    "private-skills.bundle",
    "private-skills-manifest.json",
  ];
  const actualNames = release.assets.map((asset) => asset.name).sort();
  if (actualNames.join("\n") !== expectedNames.toSorted().join("\n")) {
    fail(`${release.tag_name} must contain exactly the two Skill client assets`);
  }

  const bundleAsset = requireAsset(release, "private-skills.bundle");
  const manifestAsset = requireAsset(release, "private-skills-manifest.json");
  const manifestBytes = await authenticatedBytes(manifestAsset, downloadAsset);
  const manifest = parseJson(manifestBytes, "Skill manifest");
  validateSkillManifest(manifest, release.tag_name);
  const bundle = assetLock(bundleAsset);
  if (bundle.length !== manifest.bundleLength || bundle.sha256 !== manifest.bundleSha256) {
    fail("Skill bundle metadata does not match the manifest it shipped with");
  }
  if (
    Number.isSafeInteger(currentLock.releaseSequence)
    && manifest.releaseId !== currentLock.releaseId
    && manifest.releaseSequence <= currentLock.releaseSequence
  ) {
    fail("Skill release sequence must increase");
  }

  return {
    schemaVersion: 2,
    releaseId: manifest.releaseId,
    releaseSequence: manifest.releaseSequence,
    bundleFormatVersion: manifest.bundleFormatVersion,
    minimumAppServerVersion: manifest.minimumAppServerVersion,
    maximumAppServerVersion: manifest.maximumAppServerVersion,
    minimumPrivateProtocolVersion: manifest.minimumPrivateProtocolVersion,
    maximumPrivateProtocolVersion: manifest.maximumPrivateProtocolVersion,
    bundle,
    manifest: assetLock(manifestAsset),
  };
}

export function assertCompatible(runtimeLock, skillLock) {
  assertRuntimeSkillCompatible(runtimeLock, skillLock);
}

function validateFunAsrManifestIdentity(manifest, platform, archive) {
  if (
    manifest?.schema_version !== 1
    || typeof manifest.version !== "string"
    || manifest.version.length === 0
    || manifest.platform !== platform
    || !GIT_REVISION.test(manifest.source_commit ?? "")
    || typeof manifest.package_root !== "string"
    || manifest.package_root.length === 0
    || !Array.isArray(manifest.files)
  ) {
    fail(`${platform} FunASR manifest identity is invalid`);
  }
  // The archive is hundreds of megabytes, so it is never downloaded here. Its identity comes from
  // GitHub's published digest and is only accepted when the signed manifest agrees: the signature
  // covers the manifest, and the manifest names the archive, so agreement between the two is what
  // ties the recorded digest back to the signing key.
  if (
    manifest.archive?.name !== archive.name
    || manifest.archive?.bytes !== archive.length
    || manifest.archive?.sha256 !== archive.sha256
  ) {
    fail(`${platform} FunASR archive metadata does not match the signed manifest`);
  }
}

export async function buildFunAsrLock({ release, currentLock, platform, downloadAsset }) {
  validateRelease(release, "FunASR");
  if (!PLATFORMS.includes(platform)) fail("FunASR platform is unsupported");
  if (currentLock?.schemaVersion !== 3) fail("FunASR lock schema is invalid");

  const archiveSuffix = platform === "windows-x64" ? ".zip" : ".tar.gz";
  const version = release.tag_name.replace(/^v/u, "");
  const manifestAsset = requireAsset(release, `funasr-release-manifest-${platform}.json`);
  const archiveAsset = requireAsset(
    release,
    `funasr-runtime-${platform}-${version}${archiveSuffix}`,
  );
  // Not every platform publishes a signature — darwin currently does not — and the lock records
  // that by omitting the field entirely rather than by storing a null. Whether one is required is
  // therefore read from the lock being replaced, so this cannot quietly drop an existing signature
  // or invent one that was never published.
  const signatureAsset = release.assets.find(
    (asset) => asset.name === `funasr-release-manifest-${platform}.sig.json`,
  );
  const signatureWasLocked = Boolean(currentLock.platforms?.[platform]?.signature);
  if (signatureWasLocked && !signatureAsset) {
    fail(`${release.tag_name} is missing the ${platform} FunASR manifest signature the lock requires`);
  }

  const manifestBytes = await authenticatedBytes(
    manifestAsset,
    downloadAsset,
    FUNASR_API_ASSET_PREFIX,
  );
  if (signatureAsset) {
    const signatureBytes = await authenticatedBytes(
      signatureAsset,
      downloadAsset,
      FUNASR_API_ASSET_PREFIX,
    );
    verifyManifestSignature(manifestBytes, signatureBytes, currentLock, `${platform} FunASR`);
  }
  const manifest = parseJson(manifestBytes, `${platform} FunASR manifest`);
  const archive = assetLock(archiveAsset, FUNASR_API_ASSET_PREFIX, { withName: true });
  validateFunAsrManifestIdentity(manifest, platform, archive);

  const nextIdentity = {
    releaseTag: release.tag_name,
    version: manifest.version,
    sourceCommit: manifest.source_commit,
    packageRoot: manifest.package_root,
    sourceRevision: manifest.source_revision ?? manifest.source_commit,
    archive,
    manifest: assetLock(manifestAsset, FUNASR_API_ASSET_PREFIX, { withName: true }),
    ...(signatureAsset
      ? { signature: assetLock(signatureAsset, FUNASR_API_ASSET_PREFIX, { withName: true }) }
      : {}),
  };

  const currentIdentity = currentLock.platforms?.[platform];
  if (currentIdentity?.releaseTag === release.tag_name
    && !isDeepStrictEqual(currentIdentity, nextIdentity)) {
    fail(`${platform} FunASR ${release.tag_name} is already locked to different assets`);
  }

  // Every other platform is copied through untouched. Platform isolation is the whole point of
  // schema 3 — updating macOS must not move what Windows runs — and the caller asserts this held.
  return {
    ...currentLock,
    platforms: { ...currentLock.platforms, [platform]: nextIdentity },
  };
}

function parseArguments(argv) {
  const result = {
    runtimeTag: null,
    skillTag: null,
    funasrTag: null,
    platforms: [],
    dryRun: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--runtime-tag") result.runtimeTag = argv[++index];
    // Repeatable. A bundle-format bump has no legal single-platform intermediate state — the
    // compatibility gate below spans every platform — so all of them must land in one write.
    else if (argument === "--platform") result.platforms.push(argv[++index]);
    else if (argument === "--skill-tag") result.skillTag = argv[++index];
    else if (argument === "--funasr-tag") result.funasrTag = argv[++index];
    else if (argument === "--dry-run") result.dryRun = true;
    else if (argument === "--help" || argument === "-h") result.help = true;
    else fail(`unknown argument: ${argument}`);
  }
  if (!result.help && !result.runtimeTag && !result.skillTag && !result.funasrTag) {
    fail("provide --runtime-tag, --skill-tag, --funasr-tag, or a combination");
  }
  const needsPlatform = Boolean(result.runtimeTag) || Boolean(result.funasrTag);
  if (!result.help && needsPlatform !== (result.platforms.length > 0)) {
    fail("--runtime-tag and --funasr-tag each require --platform");
  }
  if (new Set(result.platforms).size !== result.platforms.length) {
    fail("--platform was repeated with the same value");
  }
  // FunASR identity is per-platform and its guard compares every OTHER platform byte for byte,
  // so replacing several at once would defeat that check rather than satisfy it.
  if (result.funasrTag && result.platforms.length > 1) {
    fail("--funasr-tag replaces one platform at a time");
  }
  return result;
}

function ghApi(endpoint, raw = false) {
  const args = ["api", endpoint];
  if (raw) args.push("-H", "Accept: application/octet-stream");
  try {
    return execFileSync("gh", args, { encoding: raw ? null : "utf8", maxBuffer: MAX_RELEASE_ASSET_BYTES });
  } catch (error) {
    const message = error?.stderr?.toString().trim() || error.message;
    return fail(`GitHub API request failed: ${message}`);
  }
}

function fetchRelease(tag, repository = REPOSITORY) {
  return JSON.parse(ghApi(`repos/${repository}/releases/tags/${tag}`));
}

function downloadAsset(asset) {
  const endpoint = new URL(asset.url).pathname.replace(/^\//u, "");
  return ghApi(endpoint, true);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function writeAtomically(updates) {
  const originals = new Map();
  const temporary = [];
  try {
    for (const [file, value] of updates) {
      originals.set(file, readFileSync(file));
      const temp = `${file}.tmp-${process.pid}`;
      writeFileSync(temp, json(value), { flag: "wx" });
      temporary.push(temp);
    }
    for (const [file] of updates) {
      renameSync(`${file}.tmp-${process.pid}`, file);
    }
  } catch (error) {
    for (const [file, bytes] of originals) writeFileSync(file, bytes);
    throw error;
  } finally {
    for (const temp of temporary) rmSync(temp, { force: true });
  }
}

function printHelp() {
  process.stdout.write(`Usage:
  pnpm release-locks:update -- --runtime-tag runtime-vX --platform windows-x64 [--skill-tag skills-vY]
  pnpm release-locks:update -- --skill-tag skills-vY
  pnpm release-locks:update -- --funasr-tag vX --platform darwin-arm64
  pnpm release-locks:update -- --runtime-tag runtime-vX \
    --platform windows-x64 --platform darwin-arm64 --skill-tag skills-vY

Options:
  --runtime-tag TAG  Published, signed Runtime Release tag
  --funasr-tag TAG   Published, signed FunASR Release tag
  --platform PLATFORM Platform to replace; required by --runtime-tag and --funasr-tag.
                     Repeatable for --runtime-tag; --funasr-tag takes exactly one.
  --skill-tag TAG    Published Skill Release tag (platform independent)
  --dry-run          Validate and print without changing files

Only the named platforms are replaced; every other platform is carried through unchanged and
checked byte for byte. The FunASR archive is never downloaded — it is hundreds of megabytes,
and its identity is taken from GitHub's digest only when the signed manifest agrees.

Repeat --platform when a Runtime bumps an identity the Skill lock must match, such as
privateSkillBundleFormat. Compatibility is gated across EVERY platform in the finished lock, so
a bundle-format migration has no legal single-platform intermediate state: pass both platforms
and the Skill tag in one invocation, or every ordering fails.
`);
}

async function runCli() {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) return printHelp();
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const runtimeFile = path.join(root, "runtime", "runtime-release.lock.json");
  const skillFile = path.join(root, "runtime", "skill-release.lock.json");
  const funasrFile = path.join(root, "runtime", "funasr-release.lock.json");
  const currentRuntime = readJson(runtimeFile);
  const currentSkill = readJson(skillFile);
  const currentFunAsr = readJson(funasrFile);
  // Fold the platforms in one at a time against the accumulating lock, so each keeps the
  // "carried through byte for byte" guarantee, then gate the finished lock once.
  let runtime = currentRuntime;
  if (args.runtimeTag) {
    const release = fetchRelease(args.runtimeTag);
    for (const platform of args.platforms) {
      runtime = await buildRuntimeLock({
        release,
        currentLock: runtime,
        platform,
        downloadAsset,
      });
    }
  }
  const skill = args.skillTag
    ? await buildSkillLock({
      release: fetchRelease(args.skillTag),
      currentLock: currentSkill,
      downloadAsset,
    })
    : currentSkill;
  // Guarded above to a single platform: its identity check is "every OTHER platform unchanged".
  const funasrPlatform = args.platforms[0];
  const funasr = args.funasrTag
    ? await buildFunAsrLock({
      release: fetchRelease(args.funasrTag, FUNASR_REPOSITORY),
      currentLock: currentFunAsr,
      platform: funasrPlatform,
      downloadAsset,
    })
    : currentFunAsr;
  validateRuntimeLock(runtime);
  for (const identity of Object.values(runtime.platforms)) assertCompatible(identity, skill);
  if (args.funasrTag) {
    // The guide's rule, enforced rather than remembered: updating one platform must leave every
    // other platform's recorded identity byte for byte identical.
    for (const [name, identity] of Object.entries(currentFunAsr.platforms ?? {})) {
      if (name === funasrPlatform) continue;
      if (!isDeepStrictEqual(funasr.platforms[name], identity)) {
        fail(`updating ${funasrPlatform} FunASR changed the ${name} identity`);
      }
    }
    validateFunAsrLock(funasr, funasrPlatform);
  }

  const updates = new Map();
  if (args.runtimeTag) updates.set(runtimeFile, runtime);
  if (args.skillTag) updates.set(skillFile, skill);
  if (args.funasrTag) updates.set(funasrFile, funasr);
  if (args.dryRun) {
    process.stdout.write(json({ runtime, skill }));
    return;
  }
  writeAtomically(updates);
  process.stdout.write(`Updated ${[...updates.keys()].map((file) => path.relative(root, file)).join(" and ")}\n`);
  if (args.runtimeTag) {
    process.stdout.write("Next: sync runtime/protocol with the verified Agent Runtime, then run pnpm check:development-locks.\n");
  } else {
    process.stdout.write("Next: run pnpm check:development-locks.\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
