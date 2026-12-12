// Development storage belongs to a canonical worktree, not to a Runtime build.
// An explicit binding can retain a legacy generation in place, including its managed
// workspace paths. Never guess which legacy database is authoritative or open an empty
// replacement when a binding is missing, damaged, or points to unavailable storage.
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export const DEVELOPMENT_STORAGE_BINDING = "storage-v1.json";

function metadata(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function rejectSymlinkAncestors(target) {
  for (let current = target; ; current = path.dirname(current)) {
    if (metadata(current)?.isSymbolicLink()) {
      throw new Error("Development storage must not contain symlinks.");
    }
    if (path.dirname(current) === current) return;
  }
}

function directory(target, { required = false } = {}) {
  rejectSymlinkAncestors(target);
  if (required && !metadata(target)?.isDirectory()) {
    throw new Error(`Bound development storage is unavailable: ${target}`);
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  if (!metadata(target)?.isDirectory())
    throw new Error("Invalid development storage directory.");
  return realpathSync(target);
}

// Preserve the previous short workspace/PPT identifier only when adopting legacy data.
function legacyEnvironmentId(repository, runtimeContentId) {
  const repo = Buffer.from(repository, "utf8");
  const runtime = Buffer.from(runtimeContentId, "utf8");
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32BE(repo.length, 0);
  lengths.writeUInt32BE(runtime.length, 4);
  const bytes = createHash("sha256")
    .update(lengths.subarray(0, 4))
    .update(repo)
    .update(lengths.subarray(4, 8))
    .update(runtime)
    .digest()
    .subarray(0, 10);
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  let encoded = "",
    buffer = 0,
    bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      encoded += alphabet[(buffer >>> bits) & 31];
      buffer &= (1 << bits) - 1;
    }
  }
  return encoded;
}

export function resolveDevelopmentStorage({ dataRoot, worktreeRoot, runtimeContentId, isolateRuntime = process.env.CATALYST_DEV_RUNTIME_ISOLATION === "1" }) {
  if (!path.isAbsolute(dataRoot) || !path.isAbsolute(worktreeRoot)) {
    throw new Error(
      "Development storage requires absolute data and worktree roots.",
    );
  }
  const repository = realpathSync(worktreeRoot);
  const worktreeId = createHash("sha256")
    .update(repository)
    .digest("hex")
    .slice(0, 16);
  const canonicalData = directory(dataRoot);
  const root = directory(
    path.join(canonicalData, "codex-home", "development", worktreeId),
  );
  // Explicit Runtime debugging uses a fresh, content-addressed generation. Never adopt
  // the persistent development binding or another Runtime's writable database here.
  if (isolateRuntime) {
    if (typeof runtimeContentId !== "string" || !/^[0-9a-f]{64}$/u.test(runtimeContentId)) {
      throw new Error("Runtime-isolated development requires a verified Runtime content ID.");
    }
    const environmentId = legacyEnvironmentId(repository, runtimeContentId);
    return {
      home: directory(path.join(root, runtimeContentId)),
      workspaceRoot: directory(path.join(canonicalData, "cw-d", environmentId)),
      pptProRoot: directory(path.join(canonicalData, "ppt-pro-d", environmentId)),
      bindingPath: null,
    };
  }
  const bindingPath = path.join(root, DEVELOPMENT_STORAGE_BINDING);
  // The previous source launcher already pinned an explicit generation. Read that
  // identity in place; never replace it with a fresh home after merging launchers.
  const markerPath = path.join(canonicalData, `.catalyst-development-data-${worktreeId}.json`);
  const markerInfo = metadata(markerPath);
  let markerId = null;
  if (markerInfo) {
    if (!markerInfo.isFile() || markerInfo.isSymbolicLink() || markerInfo.size > 1024) {
      throw new Error("Invalid development data identity marker.");
    }
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    if (marker?.schemaVersion !== 1 || marker.worktreeId !== worktreeId
      || typeof marker.runtimeContentId !== "string"
      || !/^[0-9a-f]{64}$/u.test(marker.runtimeContentId)
      || Object.keys(marker).sort().join(",") !== "runtimeContentId,schemaVersion,worktreeId") {
      throw new Error("Invalid development data identity marker.");
    }
    markerId = marker.runtimeContentId;
    // A missing pinned home is data loss/recovery, not a fresh environment.
    directory(path.join(root, markerId), { required: true });
  }
  if (markerId && !metadata(bindingPath)) {
    const environmentId = legacyEnvironmentId(repository, markerId);
    return {
      home: directory(path.join(root, markerId), { required: true }),
      workspaceRoot: directory(path.join(canonicalData, "cw-d", environmentId)),
      pptProRoot: directory(path.join(canonicalData, "ppt-pro-d", environmentId)),
      bindingPath: markerPath,
    };
  }
  if (!metadata(bindingPath)) {
    const legacy = readdirSync(root).filter((name) =>
      /^[0-9a-f]{64}$/u.test(name),
    );
    if (legacy.length) {
      throw new Error(
        `Legacy development storage needs an explicit binding before launch: ${bindingPath}. ` +
          "Stop all development writers, back up and verify the chosen generation, then bind it " +
          "as described in docs/300-operations/300-development.md. No empty replacement was created.",
      );
    }
    directory(path.join(root, "agent-home"));
    const temporary = `${bindingPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(
        temporary,
        `${JSON.stringify({ schemaVersion: 1, worktreeId, legacyRuntimeContentId: null })}\n`,
        { flag: "wx", mode: 0o600 },
      );
      try {
        linkSync(temporary, bindingPath);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    } finally {
      if (metadata(temporary)) unlinkSync(temporary);
    }
  }
  const info = metadata(bindingPath);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > 4096) {
    throw new Error("Invalid development storage binding.");
  }
  const binding = JSON.parse(readFileSync(bindingPath, "utf8"));
  if (
    binding?.schemaVersion !== 1 ||
    binding.worktreeId !== worktreeId ||
    (binding.legacyRuntimeContentId !== null &&
      !/^[0-9a-f]{64}$/u.test(binding.legacyRuntimeContentId ?? ""))
  ) {
    throw new Error("Invalid development storage binding identity.");
  }
  const legacyId = binding.legacyRuntimeContentId;
  if (markerId && legacyId !== markerId) {
    throw new Error("Conflicting development storage identities; explicit recovery is required.");
  }
  const home = directory(path.join(root, legacyId ?? "agent-home"), {
    required: true,
  });
  const environmentId = legacyId
    ? legacyEnvironmentId(repository, legacyId)
    : worktreeId;
  return {
    home,
    workspaceRoot: directory(path.join(canonicalData, "cw-d", environmentId)),
    pptProRoot: directory(path.join(canonicalData, "ppt-pro-d", environmentId)),
    bindingPath,
  };
}
