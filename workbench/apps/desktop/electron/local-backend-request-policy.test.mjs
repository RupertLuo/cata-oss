import assert from "node:assert/strict";
import test from "node:test";

import {
  canonicalBase64DecodedSize,
  LOCAL_BACKEND_REQUEST_INVALID,
  LOCAL_BACKEND_REQUEST_TOO_LARGE,
  LocalBackendRequestPolicyError,
  MAX_RENDERER_REQUEST_BODY_BYTES,
  MAX_RENDERER_REQUEST_HEADER_COUNT,
  MAX_RENDERER_REQUEST_HEADER_VALUE_BYTES,
  MAX_RENDERER_REQUEST_PATH_BYTES,
  normalizeRendererLocalBackendRequest,
} from "./local-backend-request-policy.mjs";

function policyFailure(status, code) {
  return (error) => {
    assert.equal(error instanceof LocalBackendRequestPolicyError, true);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    return true;
  };
}

test("normalizes the exact Renderer descriptor without changing its wire fields", () => {
  const normalized = normalizeRendererLocalBackendRequest({
    method: "POST",
    path: "/v1/settings?scope=total",
    headers: [
      ["content-type", "application/json"],
      ["x-repeatable", "first"],
      ["x-repeatable", "second"],
    ],
    body: "e30=",
  });

  assert.deepEqual(normalized, {
    method: "POST",
    path: "/v1/settings?scope=total",
    headers: [
      ["content-type", "application/json"],
      ["x-repeatable", "first"],
      ["x-repeatable", "second"],
    ],
    body: "e30=",
  });
});

test("strips every Main-owned header case-insensitively while preserving ordinary duplicates", () => {
  const normalized = normalizeRendererLocalBackendRequest({
    method: "GET",
    path: "/v1/snapshot",
    headers: [
      ["Authorization", "Bearer forged"],
      ["ORIGIN", "https://forged.invalid"],
      ["X-Catalyst-Desktop-Host-Capability-Token", "forged"],
      ["x-CATALYST-diagnostic-operation-ID", "forged"],
      ["accept", "application/json"],
      ["accept", "application/problem+json"],
    ],
  });

  assert.deepEqual(normalized.headers, [
    ["accept", "application/json"],
    ["accept", "application/problem+json"],
  ]);
});

test("rejects expanded or malformed descriptor shapes with a fixed safe failure", () => {
  for (const value of [
    null,
    [],
    {},
    { method: "GET", path: "/v1/snapshot", extra: true },
    { method: {}, path: "/v1/snapshot" },
    { method: "GET bad", path: "/v1/snapshot" },
    { method: "GET", path: "https://forged.invalid/v1/snapshot" },
    { method: "GET", path: "/v1/snapshot\nforged" },
    { method: "GET", path: "/v1/snapshot", headers: {} },
    { method: "GET", path: "/v1/snapshot", headers: [["accept"]] },
    { method: "GET", path: "/v1/snapshot", headers: [["bad header", "x"]] },
    { method: "GET", path: "/v1/snapshot", headers: [["accept", "x\r\ny"]] },
    { method: "GET", path: "/v1/snapshot", body: {} },
    { method: "GET", path: "/v1/snapshot", body: "not-canonical-base64" },
  ]) {
    assert.throws(
      () => normalizeRendererLocalBackendRequest(value),
      policyFailure(400, LOCAL_BACKEND_REQUEST_INVALID),
    );
  }
});

test("rejects bounded path, header and body sizes with a fixed 413 failure", () => {
  const oversized = [
    { method: "GET", path: `/${"x".repeat(MAX_RENDERER_REQUEST_PATH_BYTES)}` },
    {
      method: "GET",
      path: "/v1/snapshot",
      headers: Array.from({ length: MAX_RENDERER_REQUEST_HEADER_COUNT + 1 }, () => ["accept", "x"]),
    },
    {
      method: "GET",
      path: "/v1/snapshot",
      headers: [["accept", "x".repeat(MAX_RENDERER_REQUEST_HEADER_VALUE_BYTES + 1)]],
    },
  ];
  for (const value of oversized) {
    assert.throws(
      () => normalizeRendererLocalBackendRequest(value),
      policyFailure(413, LOCAL_BACKEND_REQUEST_TOO_LARGE),
    );
  }

  assert.equal(MAX_RENDERER_REQUEST_BODY_BYTES, 100 * 1024 * 1024);
  assert.equal(canonicalBase64DecodedSize("e30="), 2);
  assert.equal(canonicalBase64DecodedSize("AAAA"), 3);
  assert.equal(canonicalBase64DecodedSize("A==="), null);
  assert.equal(canonicalBase64DecodedSize("AA=A"), null);
  assert.equal(canonicalBase64DecodedSize("AB=="), null);
  assert.equal(canonicalBase64DecodedSize("AAF="), null);
});
