import { createHash } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";

function requireText(value, label) {
  const text = String(value ?? "").trim();
  if (!text) throw new Error(`${label} is required.`);
  return text;
}

function bearer(token) {
  return { Authorization: `Bearer ${requireText(token, "FaynoSync token")}` };
}

async function responseJson(response, operation) {
  if (!response?.ok) {
    const prefix = `FaynoSync ${operation} failed with HTTP ${response?.status ?? "unknown"}.`;
    let detail;
    try {
      detail = String(await response?.text?.() ?? "")
        .replace(/\s+/gu, " ")
        .trim()
        .slice(0, 512);
    } catch (error) {
      throw new Error(`${prefix} The response body could not be read.`, { cause: error });
    }
    throw new Error(`${prefix}${detail ? ` ${detail}` : ""}`);
  }
  return response.json();
}

export async function findFaynoVersion({ baseUrl, token, app, version, channel, fetchImpl = fetch }) {
  const url = new URL("/search", `${requireText(baseUrl, "FaynoSync URL").replace(/\/+$/u, "")}/`);
  url.searchParams.set("app_name", requireText(app, "FaynoSync app"));
  url.searchParams.set("channel", requireText(channel, "FaynoSync channel"));
  url.searchParams.set("page", "1");
  url.searchParams.set("limit", "100");
  const payload = await responseJson(await fetchImpl(url.href, { headers: bearer(token) }), "search");
  const items = Array.isArray(payload) ? payload : (payload?.items ?? payload?.Items ?? []);
  if (!Array.isArray(items)) throw new Error("FaynoSync search returned an invalid item list.");
  const matches = items.filter((item) => String(item?.Version ?? item?.version ?? "") === version
    && String(item?.Channel ?? item?.channel ?? "") === channel);
  if (matches.length > 1) throw new Error(`FaynoSync search returned multiple records for ${app} ${version} ${channel}; expected exactly one.`);
  return matches[0] ?? null;
}

function artifactName(artifact) {
  const link = artifact?.link ?? artifact?.Link;
  if (typeof link === "string" && URL.canParse(link)) {
    return path.posix.basename(new URL(link).pathname);
  }
  return String(artifact?.name ?? artifact?.Name ?? artifact?.package ?? artifact?.Package ?? "");
}

function artifactTuple(artifact) {
  return {
    name: artifactName(artifact),
    platform: String(artifact?.platform ?? artifact?.Platform ?? ""),
    arch: String(artifact?.arch ?? artifact?.Arch ?? ""),
    link: String(artifact?.link ?? artifact?.Link ?? ""),
  };
}

function validateExpected(expected) {
  if (!Array.isArray(expected) || expected.length === 0) throw new Error("Expected FaynoSync artifacts are required.");
  const names = new Set();
  for (const item of expected) {
    if (!item || !requireText(item.name, "artifact name") || names.has(item.name)
      || !requireText(item.platform, "artifact platform") || !requireText(item.arch, "artifact architecture")
      || item.updater !== "electron-builder" || !requireText(item.channel, "artifact channel")
      || !Number.isSafeInteger(item.length) || item.length <= 0 || !/^[0-9a-f]{64}$/u.test(item.sha256 ?? "")) {
      throw new Error("Expected FaynoSync artifact matrix is invalid or duplicate.");
    }
    names.add(item.name);
  }
}

export function reconcileFaynoArtifacts({ expected, versionRecord }) {
  validateExpected(expected);
  if (!versionRecord) return { state: "missing", upload: expected };
  const expectedChannel = new Set(expected.map(({ channel }) => channel));
  const recordChannel = String(versionRecord.Channel ?? versionRecord.channel ?? "");
  if (expectedChannel.size !== 1 || !expectedChannel.has(recordChannel)) throw new Error("FaynoSync channel does not match the expected release.");
  const recordUpdater = versionRecord.Updater ?? versionRecord.updater;
  if (recordUpdater !== undefined && recordUpdater !== "electron-builder") throw new Error("FaynoSync updater does not match electron-builder.");
  const artifacts = versionRecord.Artifacts ?? versionRecord.artifacts ?? [];
  if (!Array.isArray(artifacts)) throw new Error("FaynoSync artifact list is invalid.");
  const expectedByName = new Map(expected.map((item) => [item.name, item]));
  const seen = new Set();
  for (const artifact of artifacts) {
    const tuple = artifactTuple(artifact);
    if (!tuple.name || seen.has(tuple.name)) throw new Error(`FaynoSync duplicate artifact: ${tuple.name || "unnamed"}.`);
    seen.add(tuple.name);
    const wanted = expectedByName.get(tuple.name);
    if (!wanted) throw new Error(`FaynoSync unexpected artifact: ${tuple.name}.`);
    if (tuple.platform !== wanted.platform) throw new Error(`FaynoSync platform mismatch for ${tuple.name}.`);
    if (tuple.arch !== wanted.arch) throw new Error(`FaynoSync architecture mismatch for ${tuple.name}.`);
    if (!tuple.link) throw new Error(`FaynoSync artifact link is missing for ${tuple.name}.`);
  }
  const upload = expected.filter(({ name }) => !seen.has(name));
  const published = Boolean(versionRecord.Published ?? versionRecord.published);
  if (published && upload.length) throw new Error("FaynoSync published release is immutable; artifact matrix conflict detected.");
  return { state: published ? "complete-published" : (upload.length ? "partial-unpublished" : "complete-unpublished"), upload };
}

async function hashResponse(response, expectedArtifact) {
  if (!response?.ok || ![200, 206].includes(response.status)) {
    throw new Error(`FaynoSync range download failed for ${expectedArtifact.name} with HTTP ${response?.status ?? "unknown"}.`);
  }
  if (!response.body) throw new Error(`FaynoSync download stream is missing for ${expectedArtifact.name}.`);
  const hash = createHash("sha256");
  let length = 0;
  for await (const chunk of Readable.fromWeb(response.body)) {
    length += chunk.length;
    hash.update(chunk);
  }
  const sha256 = hash.digest("hex");
  if (length !== expectedArtifact.length) throw new Error(`FaynoSync length mismatch for ${expectedArtifact.name}.`);
  if (sha256 !== expectedArtifact.sha256) throw new Error(`FaynoSync SHA-256 mismatch for ${expectedArtifact.name}.`);
}

export async function verifyFaynoArtifactBytes({ expected, artifacts, fetchImpl = fetch }) {
  validateExpected(expected);
  if (!Array.isArray(artifacts)) throw new Error("FaynoSync artifacts are required for byte verification.");
  const remoteByName = new Map(artifacts.map((artifact) => [artifactName(artifact), artifact]));
  if (remoteByName.size !== artifacts.length) throw new Error("FaynoSync duplicate artifact links cannot be verified.");
  for (const item of expected) {
    const artifact = remoteByName.get(item.name);
    if (!artifact) throw new Error(`FaynoSync artifact is missing: ${item.name}.`);
    await hashResponse(await fetchImpl(artifact.link ?? artifact.Link, { headers: { Range: "bytes=0-" } }), item);
  }
  return true;
}

export async function setFaynoPublished({ baseUrl, token, versionRecord, publish, fetchImpl = fetch }) {
  if (!versionRecord || typeof versionRecord !== "object") throw new Error("FaynoSync version record is required.");
  const data = {
    id: requireText(versionRecord.ID ?? versionRecord.id, "FaynoSync version id"),
    app_name: requireText(versionRecord.AppName ?? versionRecord.appName ?? versionRecord.app_name, "FaynoSync app name"),
    version: requireText(versionRecord.Version ?? versionRecord.version, "FaynoSync version"),
    channel: requireText(versionRecord.Channel ?? versionRecord.channel, "FaynoSync channel"),
    publish: Boolean(publish),
    critical: Boolean(versionRecord.Critical ?? versionRecord.critical),
    intermediate: Boolean(versionRecord.Intermediate ?? versionRecord.intermediate),
  };
  const rollout = versionRecord.RolloutPercent ?? versionRecord.rolloutPercent ?? versionRecord.rollout;
  if (rollout !== undefined && rollout !== null) {
    if (!Number.isSafeInteger(rollout) || rollout < 0 || rollout > 100) {
      throw new Error("FaynoSync rollout must be an integer between 0 and 100.");
    }
    data.rollout = rollout;
  }
  const body = new FormData();
  body.set("data", JSON.stringify(data));
  const url = new URL("/apps/update", `${requireText(baseUrl, "FaynoSync URL").replace(/\/+$/u, "")}/`);
  const response = await fetchImpl(url.href, {
    method: "POST",
    headers: bearer(token),
    body,
  });
  await responseJson(response, "publish");
  return true;
}
