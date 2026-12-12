import { createReadStream } from "node:fs";
import path from "node:path";

import { hashReleaseAssets, reconcileReleaseAssets } from "./desktop-release-manifest.mjs";

const FINAL_MANIFEST = "desktop-release-manifest.json";

export async function uploadDesktopReleaseAssets({
  repository,
  tag,
  releaseId,
  files,
  token,
  fetchImpl = globalThis.fetch,
  wait = delay,
  retryDelaysMs = [2_000, 5_000],
}) {
  const [owner, repo, extra] = String(repository ?? "").split("/");
  if (!owner || !repo || extra || !/^desktop-v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(tag ?? "")
    || !Number.isSafeInteger(releaseId) || releaseId <= 0
    || !Array.isArray(files) || files.length === 0 || !token || typeof fetchImpl !== "function") {
    throw new Error("Desktop release upload configuration is invalid.");
  }
  const roots = new Set(files.map((file) => path.dirname(path.resolve(file))));
  if (roots.size !== 1) throw new Error("Desktop release assets must share one output directory.");
  const root = [...roots][0];
  const names = files.map((file) => path.basename(file));
  if (new Set(names).size !== names.length) throw new Error("Desktop release asset names must be unique.");
  const expected = await hashReleaseAssets({ root, names });
  const expectedNames = new Set(names);
  const uploaded = [];
  const reused = [];

  for (let attempt = 0; ; attempt += 1) {
    const release = await getReleaseWithRetry({
      owner, repo, tag, releaseId, token, fetchImpl, wait, retryDelaysMs,
    });
    assertDraftPrerelease(release, tag);
    if (release.assets?.some(({ name }) => name === FINAL_MANIFEST)
      && !expectedNames.has(FINAL_MANIFEST)) {
      throw new Error("Unexpected reserved release asset: desktop-release-manifest.json.");
    }
    const reconciliation = reconcileReleaseAssets({
      expected,
      remoteAssets: (release.assets ?? []).filter(({ name }) => expectedNames.has(name)),
    });
    for (const asset of reconciliation.reused) {
      if (!reused.includes(asset.name) && !uploaded.includes(asset.name)) reused.push(asset.name);
    }
    if (reconciliation.upload.length === 0) return { uploaded, reused };

    let retry = false;
    for (const asset of reconciliation.upload) {
      const file = path.join(root, asset.name);
      const body = createReadStream(file);
      let response;
      try {
        const uploadUrl = new URL(
          `/repos/${owner}/${repo}/releases/${release.id}/assets`,
          "https://uploads.github.com",
        );
        uploadUrl.searchParams.set("name", asset.name);
        response = await fetchImpl(uploadUrl, {
          method: "POST",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            "content-length": String(asset.length),
            "content-type": "application/octet-stream",
            "x-github-api-version": "2022-11-28",
          },
          body,
          duplex: "half",
        });
      } catch (error) {
        body.destroy();
        if (attempt >= retryDelaysMs.length) throw new Error("GitHub release asset upload failed.", { cause: error });
        retry = true;
        break;
      }
      body.destroy();
      if (!response.ok) {
        if (attempt >= retryDelaysMs.length) {
          throw new Error(`GitHub release asset upload failed with HTTP ${response.status}.`);
        }
        retry = true;
        break;
      }
      const created = await response.json();
      if (created.name !== asset.name || created.size !== asset.length
        || (created.digest != null && created.digest !== `sha256:${asset.sha256}`)) {
        throw new Error(`GitHub did not attest uploaded release asset bytes: ${asset.name}.`);
      }
      if (!uploaded.includes(asset.name)) uploaded.push(asset.name);
    }
    if (!retry) {
      const verified = await getReleaseWithRetry({
        owner, repo, tag, releaseId, token, fetchImpl, wait, retryDelaysMs,
      });
      assertDraftPrerelease(verified, tag);
      const complete = reconcileReleaseAssets({
        expected,
        remoteAssets: (verified.assets ?? []).filter(({ name }) => expectedNames.has(name)),
      });
      if (complete.upload.length === 0) return { uploaded, reused };
      retry = true;
    }
    if (attempt >= retryDelaysMs.length) {
      throw new Error("GitHub release asset upload could not be reconciled.");
    }
    await wait(retryDelaysMs[attempt]);
  }
}

async function getRelease({ owner, repo, releaseId, token, fetchImpl }) {
  const url = new URL(
    `/repos/${owner}/${repo}/releases/${releaseId}`,
    "https://api.github.com",
  );
  const response = await fetchImpl(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!response.ok) throw new Error(`GitHub draft release query failed with HTTP ${response.status}.`);
  return response.json();
}

async function getReleaseWithRetry(options) {
  const { retryDelaysMs, wait } = options;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await getRelease(options);
    } catch (error) {
      if (attempt >= retryDelaysMs.length
        || !/(?:HTTP (?:408|429|5\d\d)|fetch failed|network|timeout|connection)/iu.test(error.message)) {
        throw error;
      }
      await wait(retryDelaysMs[attempt]);
    }
  }
}

function assertDraftPrerelease(release, tag) {
  if (!Number.isSafeInteger(release?.id) || release.id <= 0
    || (release.tag_name && release.tag_name !== tag)
    || release.draft !== true || release.prerelease !== true
    || !Array.isArray(release.assets)) {
    throw new Error("GitHub release is not the expected draft prerelease.");
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
