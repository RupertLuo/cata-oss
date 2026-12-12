import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  findFaynoVersion,
  reconcileFaynoArtifacts,
  setFaynoPublished,
  verifyFaynoArtifactBytes,
} from "./faynosync-release.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const expected = [
  { name: "app.exe", platform: "win32", arch: "x64", updater: "electron-builder", channel: "internal", length: 3, sha256: digest("win") },
  { name: "latest.yml", platform: "win32", arch: "x64", updater: "electron-builder", channel: "internal", length: 3, sha256: digest("yml") },
];
const record = (overrides = {}) => ({
  ID: "version-id", AppName: "desktop", Version: "1.2.3", Channel: "internal",
  Published: false, Critical: false, Intermediate: false, Updater: "electron-builder",
  Artifacts: expected.map((item) => ({
    link: `https://files.example/${item.name}`, platform: item.platform, arch: item.arch,
    package: item.name,
  })),
  ...overrides,
});

function jsonResponse(value, ok = true) {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => value,
    text: async () => JSON.stringify(value),
  };
}

test("findFaynoVersion returns no record and accepts one exact record", async () => {
  const empty = await findFaynoVersion({ baseUrl: "https://updates.example", token: "secret", app: "desktop", version: "1.2.3", channel: "internal", fetchImpl: async () => jsonResponse({ items: [] }) });
  assert.equal(empty, null);
  const found = await findFaynoVersion({ baseUrl: "https://updates.example/", token: "secret", app: "desktop", version: "1.2.3", channel: "internal", fetchImpl: async (url, init) => {
    assert.match(url, /\/search\?/u);
    assert.equal(init.headers.Authorization, "Bearer secret");
    return jsonResponse({ items: [record()] });
  } });
  assert.equal(found.ID, "version-id");
});

test("reconcile supports new, partial unpublished, and matching unpublished retries", () => {
  assert.deepEqual(reconcileFaynoArtifacts({ expected, versionRecord: null }), { state: "missing", upload: expected });
  const partial = record({ Artifacts: record().Artifacts.slice(0, 1) });
  assert.deepEqual(reconcileFaynoArtifacts({ expected, versionRecord: partial }), { state: "partial-unpublished", upload: [expected[1]] });
  assert.deepEqual(reconcileFaynoArtifacts({ expected, versionRecord: record() }), { state: "complete-unpublished", upload: [] });
});

test("published matching retry is idempotent while published differences conflict", () => {
  assert.deepEqual(reconcileFaynoArtifacts({ expected, versionRecord: record({ Published: true }) }), { state: "complete-published", upload: [] });
  assert.throws(() => reconcileFaynoArtifacts({ expected, versionRecord: record({ Published: true, Artifacts: record().Artifacts.slice(0, 1) }) }), /published.*immutable|conflict/iu);
});

test("reconcile rejects duplicates, unexpected artifacts, and tuple metadata drift", () => {
  for (const mutate of [
    (r) => r.Artifacts.push(r.Artifacts[0]),
    (r) => r.Artifacts.push({ ...r.Artifacts[0], package: "extra.exe", link: "https://files.example/extra.exe" }),
    (r) => { r.Artifacts[0].platform = "linux"; },
    (r) => { r.Artifacts[0].arch = "arm64"; },
    (r) => { r.Channel = "stable"; },
    (r) => { r.Updater = "manual"; },
  ]) {
    const value = structuredClone(record()); mutate(value);
    assert.throws(() => reconcileFaynoArtifacts({ expected, versionRecord: value }), /duplicate|unexpected|platform|arch|channel|updater/iu);
  }
});

test("verifyFaynoArtifactBytes detects same-version links with different bytes", async () => {
  const artifacts = record().Artifacts;
  const bodies = new Map([[artifacts[0].link, "bad"], [artifacts[1].link, "yml"]]);
  await assert.rejects(verifyFaynoArtifactBytes({ expected, artifacts, fetchImpl: async (url, init) => {
    assert.equal(init.headers.Range, "bytes=0-");
    return new Response(bodies.get(url), { status: 206 });
  } }), /SHA-256|length/iu);
});

test("verifyFaynoArtifactBytes rejects range and stream failures", async () => {
  await assert.rejects(verifyFaynoArtifactBytes({ expected, artifacts: record().Artifacts, fetchImpl: async () => new Response("no", { status: 416 }) }), /range|download/iu);
  await assert.rejects(verifyFaynoArtifactBytes({ expected, artifacts: record().Artifacts, fetchImpl: async () => { throw new Error("stream failed"); } }), /stream failed/iu);
});

test("setFaynoPublished submits multipart data while preserving version flags", async () => {
  const calls = [];
  const result = await setFaynoPublished({ baseUrl: "https://updates.example", token: "secret", versionRecord: record({ Critical: true, Intermediate: true, RolloutPercent: 25 }), publish: true, fetchImpl: async (url, init) => {
    calls.push({ url, init });
    return jsonResponse({ ok: true });
  } });
  assert.equal(result, true);
  assert.ok(calls[0].init.body instanceof FormData);
  assert.equal(calls[0].init.headers["Content-Type"], undefined);
  assert.deepEqual(JSON.parse(calls[0].init.body.get("data")), {
    id: "version-id",
    app_name: "desktop",
    version: "1.2.3",
    channel: "internal",
    publish: true,
    critical: true,
    intermediate: true,
    rollout: 25,
  });
});

test("final readback failure is fatal", async () => {
  await assert.rejects(findFaynoVersion({ baseUrl: "https://updates.example", token: "secret", app: "desktop", version: "1.2.3", channel: "internal", fetchImpl: async () => jsonResponse({ items: [record(), record({ ID: "other" })] }) }), /exactly one|multiple/iu);
  await assert.rejects(setFaynoPublished({ baseUrl: "https://updates.example", token: "secret", versionRecord: record(), publish: true, fetchImpl: async () => jsonResponse({}, false) }), /publish/iu);
  await assert.rejects(setFaynoPublished({ baseUrl: "https://updates.example", token: "secret", versionRecord: { ID: "version-id" }, publish: true }), /app name|version|channel/iu);
});

test("publication failures preserve a bounded server permission diagnostic", async () => {
  await assert.rejects(
    setFaynoPublished({
      baseUrl: "https://updates.example",
      token: "secret",
      versionRecord: record(),
      publish: true,
      fetchImpl: async () => new Response(
        JSON.stringify({ error: "API tokens are restricted to app upload" }),
        { status: 403, headers: { "content-type": "application/json" } },
      ),
    }),
    /HTTP 403.*restricted to app upload/iu,
  );
});
