import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PRODUCT_ACCOUNT_AUTHORITIES,
  RUN_PROFILE_MODES,
} from "./run-profile.mjs";

export const E2E_ROOT_PROOF_FILE = ".catalyst-e2e-temporary-root.json";
const MAX_PROOF_BYTES = 4096;

export function bindDevelopmentDataRoot({
  runProfile,
  environment = process.env,
  repositoryRoot,
}) {
  if (runProfile?.mode !== RUN_PROFILE_MODES.DEVELOPMENT) return null;
  // Open-source edition: normal development directly uses the standard local data root
  // (CATALYST_DATA_ROOT -> data-location.json -> ~/Library/Application Support/catalyst_agent).
  // Only mock Product Account tests still require an isolated worktree directory.
  if (runProfile.productAccountAuthority !== PRODUCT_ACCOUNT_AUTHORITIES.MOCK) {
    return null;
  }
  if (!path.isAbsolute(repositoryRoot)) {
    throw new Error("Cata development data-root inputs are invalid.");
  }
  const worktreeId = createHash("sha256")
    .update(realpathSync(repositoryRoot))
    .digest("hex")
    .slice(0, 16);
  const suffix =
    runProfile.productAccountAuthority === PRODUCT_ACCOUNT_AUTHORITIES.MOCK
      ? ["mock-product-account"]
      : [];
  const requested = environment.CATALYST_DATA_ROOT?.trim();
  if (!requested || !path.isAbsolute(requested)) {
    throw new Error(
      "Development requires the current worktree's isolated data root.",
    );
  }
  const selected = canonicalProspectivePath(requested);
  if (
    !samePath(
      normalizeSystemPath(path.resolve(requested)),
      normalizeSystemPath(selected),
    )
  ) {
    throw new Error("Development data root must not contain a symbolic link.");
  }
  const expectedSuffix = path.join("development", worktreeId, ...suffix);
  const selectedSegments = selected.split(path.sep).filter(Boolean);
  const suffixSegments = expectedSuffix.split(path.sep).filter(Boolean);
  if (!endsWithSegments(selected, suffixSegments)) {
    throw new Error(
      "Development requires the current worktree's isolated data root.",
    );
  }
  const developmentBase = selectedSegments
    .slice(0, selectedSegments.length - suffixSegments.length)
    .reduce(
      (current, segment) => path.join(current, segment),
      path.parse(selected).root,
    );
  if (existsSync(path.join(developmentBase, ".catalyst-data-root.json"))) {
    throw new Error(
      "Cata development data must not use a production data root.",
    );
  }
  mkdirSync(selected, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(selected);
  if (
    !metadata.isDirectory()
    || metadata.isSymbolicLink()
    || !samePath(realpathSync(selected), selected)
  ) {
    throw new Error("Development data root must be a stable plain directory.");
  }
  environment.CATALYST_DATA_ROOT = selected;
  return { root: selected, source: "env", warning: null };
}

function samePath(left, right) {
  return process.platform === "win32"
    ? left.toLocaleLowerCase("en-US") === right.toLocaleLowerCase("en-US")
    : left === right;
}

function normalizeSystemPath(value) {
  if (
    process.platform === "darwin"
    && value.startsWith(`${path.sep}var${path.sep}`)
  ) {
    return path.join(path.sep, "private", value);
  }
  if (
    process.platform === "darwin"
    && value.startsWith(`${path.sep}tmp${path.sep}`)
  ) {
    return path.join(path.sep, "private", value);
  }
  return value;
}

function endsWithSegments(candidate, suffixSegments) {
  const segments = candidate.split(path.sep).filter(Boolean);
  return (
    segments.length >= suffixSegments.length
    && suffixSegments.every((segment, index) =>
      samePath(
        segment,
        segments[segments.length - suffixSegments.length + index],
      ),
    )
  );
}

function canonicalProspectivePath(candidate) {
  let existing = path.resolve(candidate);
  const missing = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing)
      throw new Error("Development data-root parent is unavailable.");
    missing.push(path.basename(existing));
    existing = parent;
  }
  return path.join(realpathSync(existing), ...missing.reverse());
}

export function preflightRunProfileDataRoot({
  runProfile,
  environment = process.env,
  repositoryRoot,
}) {
  const requiresPreflight =
    runProfile?.mode === RUN_PROFILE_MODES.E2E
    || runProfile?.productAccountAuthority === PRODUCT_ACCOUNT_AUTHORITIES.MOCK;
  if (!requiresPreflight) return null;
  const root = environment.CATALYST_DATA_ROOT?.trim();
  if (!root || !path.isAbsolute(root)) {
    throw new Error(
      "Cata E2E or mock Product Account requires an explicit isolated data root.",
    );
  }
  const resolution = { root, source: "env", warning: null };
  assertRunProfileDataRoot({
    runProfile,
    resolution,
    environment,
    repositoryRoot,
  });
  return resolution;
}

export function assertRunProfileDataRoot({
  runProfile,
  resolution,
  environment = process.env,
  repositoryRoot,
}) {
  if (!runProfile || !resolution || !path.isAbsolute(resolution.root)) {
    throw new Error("Cata RunProfile data root is invalid.");
  }
  if (runProfile.mode === RUN_PROFILE_MODES.E2E) {
    assertE2eTemporaryRoot(
      resolution,
      environment.CATALYST_E2E_DATA_ROOT_NONCE,
    );
  }
  if (runProfile.productAccountAuthority !== PRODUCT_ACCOUNT_AUTHORITIES.MOCK)
    return resolution;
  if (runProfile.mode === RUN_PROFILE_MODES.E2E) return resolution;
  if (!path.isAbsolute(repositoryRoot)) {
    throw new Error("Mock Product Account development root is invalid.");
  }
  let rootMetadata;
  let canonicalRoot;
  try {
    rootMetadata = lstatSync(resolution.root);
    canonicalRoot = realpathSync(resolution.root);
  } catch {
    throw new Error(
      "Mock Product Account development requires the launcher-owned isolated data root.",
    );
  }
  const worktreeId = createHash("sha256")
    .update(realpathSync(repositoryRoot))
    .digest("hex")
    .slice(0, 16);
  const requiredSuffix = path.join(
    "development",
    worktreeId,
    "mock-product-account",
  );
  if (
    !rootMetadata.isDirectory()
    || rootMetadata.isSymbolicLink()
    || resolution.source !== "env"
    || !samePath(canonicalRoot, path.resolve(canonicalRoot))
    || !endsWithSegments(
      canonicalRoot,
      requiredSuffix.split(path.sep).filter(Boolean),
    )
  ) {
    throw new Error(
      "Mock Product Account development requires the launcher-owned isolated data root.",
    );
  }
  return resolution;
}

function assertE2eTemporaryRoot(resolution, nonce) {
  if (
    resolution.source !== "env"
    || typeof nonce !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      nonce,
    )
  ) {
    throw new Error("Cata E2E requires a verified temporary data root.");
  }
  let rootMetadata;
  let canonicalRoot;
  let canonicalTemporaryRoot;
  try {
    rootMetadata = lstatSync(resolution.root);
    canonicalRoot = realpathSync(resolution.root);
    canonicalTemporaryRoot = realpathSync(os.tmpdir());
  } catch {
    throw new Error("Cata E2E requires a verified temporary data root.");
  }
  if (
    !rootMetadata.isDirectory()
    || rootMetadata.isSymbolicLink()
    || !isPathInside(canonicalTemporaryRoot, canonicalRoot)
  ) {
    throw new Error("Cata E2E requires a verified temporary data root.");
  }
  const proofPath = path.join(resolution.root, E2E_ROOT_PROOF_FILE);
  let metadata;
  try {
    metadata = lstatSync(proofPath);
  } catch {
    throw new Error("Cata E2E temporary data root proof is invalid.");
  }
  if (
    !metadata.isFile()
    || metadata.isSymbolicLink()
    || metadata.size > MAX_PROOF_BYTES
  ) {
    throw new Error("Cata E2E temporary data root proof is invalid.");
  }
  let proof;
  try {
    proof = JSON.parse(readFileSync(proofPath, "utf8"));
  } catch {
    throw new Error("Cata E2E temporary data root proof is invalid.");
  }
  if (
    !proof
    || Object.keys(proof).length !== 3
    || proof.schemaVersion !== 1
    || proof?.purpose !== "catalyst-e2e-temporary-data-root"
    || proof?.nonce !== nonce
  ) {
    throw new Error("Cata E2E temporary data root proof is invalid.");
  }
}

function isPathInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative !== ""
    && !relative.startsWith(`..${path.sep}`)
    && relative !== ".."
    && !path.isAbsolute(relative)
  );
}
