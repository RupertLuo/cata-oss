import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  decodeFailureSnapshot,
  decodeStableError,
  normalizeAppFailure,
  toAppFailure,
  type SafeDiagnostic,
} from "./app-failure";
import { LocalApiError } from "./local-api-error";
import { formatFailureForCopy } from "../presentation/customer-error";

const fallback = {
  status: null,
  code: "request_failed",
  message: "Cata Local Backend rejected the request.",
  action: null,
  retryable: null,
  diagnostic: null,
} as const;

const safeErrorFixture = JSON.parse(readFileSync(resolve(
  process.cwd(),
  "../../crates/local-api/tests/fixtures/safe-error-contract.json",
), "utf8")) as {
  remoteDiagnostic: { code: string; message: string; action: string };
  expectedStableBody: {
    status: number;
    code: string;
    message: string;
    action: string;
    retryable: boolean;
    diagnostic: SafeDiagnostic;
  };
  rendererUntrustedDiagnostic: SafeDiagnostic;
  expectedRendererUntrustedDiagnostic: SafeDiagnostic;
};

describe("AppFailure", () => {
  it("decodes persisted snapshots and synthesizes safe code-only legacy failures", () => {
    const fallback = {
      code: "legacy_failure",
      message: "The background operation failed.",
      action: "Retry the operation.",
      occurredAtMs: 42,
    } as const;
    expect(decodeFailureSnapshot({
      code: "legacy_failure",
      message: "The provider rejected the background operation.",
      action: "Sign in and retry.",
      occurredAtMs: 43,
      diagnostic: {
        source: "runtime",
        rawCode: "AUTH_REQUIRED",
        rawMessage: "Provider authentication is required.",
        rawAction: null,
      },
    }, fallback)).toMatchObject({
      code: "legacy_failure",
      message: "The provider rejected the background operation.",
      occurredAtMs: 43,
      diagnostic: { rawCode: "AUTH_REQUIRED" },
    });
    expect(decodeFailureSnapshot(undefined, fallback)).toEqual({
      status: null,
      code: "legacy_failure",
      message: "The background operation failed.",
      action: "Retry the operation.",
      retryable: null,
      diagnostic: null,
      occurredAtMs: 42,
    });
    expect(decodeFailureSnapshot(null, { ...fallback, code: null })).toBeNull();
  });

  it("rejects mismatched, unbounded, or expanded persisted snapshots", () => {
    const fallback = {
      code: "legacy_failure",
      message: "The background operation failed.",
      action: null,
      occurredAtMs: 42,
    };
    expect(() => decodeFailureSnapshot({
      code: "different_failure",
      message: "Failed.",
      action: null,
      occurredAtMs: 42,
      diagnostic: null,
    }, fallback)).toThrow();
    expect(() => decodeFailureSnapshot({
      code: "legacy_failure",
      message: "x".repeat(2_049),
      action: null,
      occurredAtMs: 42,
      diagnostic: null,
    }, fallback)).toThrow();
    expect(() => decodeFailureSnapshot({
      code: "legacy_failure",
      message: "Failed.",
      action: null,
      occurredAtMs: 42,
      diagnostic: null,
      privateToken: "must-not-cross-boundary",
    }, fallback)).toThrow();
  });

  it("keeps the widest persisted legacy code envelope", () => {
    const code = `${"a".repeat(240)}-legacy_failure`;
    expect(decodeFailureSnapshot(undefined, {
      code,
      message: "The background operation failed.",
      action: null,
      occurredAtMs: 42,
    })).toMatchObject({ code, occurredAtMs: 42 });
    expect(() => decodeFailureSnapshot(undefined, {
      code: "a".repeat(257),
      message: "The background operation failed.",
      action: null,
      occurredAtMs: 42,
    })).toThrow();
  });

  it("keeps an unknown legacy failure time nullable instead of inventing epoch zero", () => {
    expect(decodeFailureSnapshot(undefined, {
      code: "legacy_failure",
      message: "The background operation failed.",
      action: null,
      occurredAtMs: null,
    })).toMatchObject({ code: "legacy_failure", occurredAtMs: null });
  });

  it("decodes bounded structured Local Backend errors", () => {
    expect(decodeStableError({
      code: "invalid_credentials",
      message: "The email or password is incorrect.",
      action: "Retry.",
      retryable: true,
      diagnostic: {
        source: "runtime",
        rawCode: "INVALID_CREDENTIALS",
        rawMessage: "Cata account request failed.",
        rawAction: "Review the account details.",
      },
    })).toEqual({
      status: null,
      code: "invalid_credentials",
      message: "The email or password is incorrect.",
      action: "Retry.",
      retryable: true,
      diagnostic: {
        source: "runtime",
        rawCode: "INVALID_CREDENTIALS",
        rawMessage: "Cata account request failed.",
        rawAction: "Review the account details.",
      },
    });
  });

  it("applies the shared safe-error fixture before display or copy without changing product fields", () => {
    const { expectedStableBody: expected, remoteDiagnostic } = safeErrorFixture;
    const decoded = decodeStableError({
      code: expected.code,
      message: expected.message,
      action: expected.action,
      retryable: expected.retryable,
      diagnostic: {
        source: "runtime",
        rawCode: remoteDiagnostic.code,
        rawMessage: remoteDiagnostic.message,
        rawAction: remoteDiagnostic.action,
      },
    });

    expect(decoded).toEqual({ ...expected, status: null });
    const copied = formatFailureForCopy({ ...decoded, status: expected.status });
    expect(copied).toContain(`错误代码：${expected.code}`);
    expect(copied).toContain(`说明：${expected.message}`);
    expect(copied).toContain("可重试：是");
    expect(copied).not.toMatch(/private\.example|\/Users\/Synthetic|C:\\Users\\Synthetic|file:\/\//u);
  });

  it("rejects unsafe nested codes and redacts secrets before display or copy", () => {
    const decoded = decodeStableError({
      code: "runtime_unavailable",
      message: "Runtime unavailable.",
      diagnostic: safeErrorFixture.rendererUntrustedDiagnostic,
    });
    expect(decoded.diagnostic).toEqual(safeErrorFixture.expectedRendererUntrustedDiagnostic);
    expect(formatFailureForCopy(decoded)).not.toMatch(
      /synthetic-secret|synthetic-token|private\.example|\/Users\/Synthetic/u,
    );
  });

  it("bounds nested diagnostic text after location expansion by Unicode code point", () => {
    const diagnostic = decodeStableError({
      code: "runtime_unavailable",
      message: "Runtime unavailable.",
      diagnostic: {
        source: "runtime",
        rawCode: "RUNTIME_UNAVAILABLE",
        rawMessage: `${'"/"'.repeat(680)}😀😀`,
        rawAction: null,
      },
    }).diagnostic;
    expect(Array.from(diagnostic?.rawMessage ?? "")).toHaveLength(2_048);
    expect(diagnostic?.rawMessage).not.toContain("/");
  });

  it("keeps compatible old error bodies and unknown safe codes", () => {
    expect(decodeStableError({
      code: "future_service_failure",
      message: "The service could not complete this request.",
    })).toEqual({
      status: null,
      code: "future_service_failure",
      message: "The service could not complete this request.",
      action: null,
      retryable: null,
      diagnostic: null,
    });
  });

  it("preserves safe future codes using the upstream ASCII contract", () => {
    for (const code of ["FUTURE_FAILURE", "123_ABC", "a9_Z", "_future"]) {
      expect(decodeStableError({ code, message: "Future failure." }).code).toBe(code);
    }
    for (const code of ["", "unsafe-code", "错误", "A".repeat(65)]) {
      expect(decodeStableError({ code, message: "Future failure." }).code)
        .toBe("request_failed");
    }
  });

  it("bounds text by Unicode code points rather than UTF-16 code units", () => {
    const emoji = "😀".repeat(2_048);
    expect(decodeStableError({
      code: "FUTURE_FAILURE",
      message: "a".repeat(2_048),
      diagnostic: { source: "local-core", rawCode: null, rawMessage: emoji, rawAction: null },
    })).toMatchObject({
      code: "FUTURE_FAILURE",
      message: "a".repeat(2_048),
      diagnostic: { rawMessage: emoji },
    });
    expect(decodeStableError({
      code: "FUTURE_FAILURE",
      message: "a".repeat(2_049),
      action: "a".repeat(2_049),
      diagnostic: { source: "local-core", rawCode: "a".repeat(2_049), rawMessage: null, rawAction: null },
    })).toMatchObject({
      code: "FUTURE_FAILURE",
      message: "Cata Local Backend rejected the request.",
      action: null,
      diagnostic: { rawCode: null },
    });
    expect(decodeStableError({
      code: "FUTURE_FAILURE",
      message: "😀".repeat(2_049),
    }).message).toBe("Cata Local Backend rejected the request.");
  });

  it("drops malformed diagnostic fields and bounds decoded strings", () => {
    expect(decodeStableError({
      code: "x".repeat(65),
      message: "x".repeat(2_049),
      action: { private: "token" },
      retryable: "yes",
      diagnostic: {
        source: "untrusted-service",
        rawCode: "secret",
        rawMessage: "secret",
        rawAction: "secret",
      },
    })).toEqual(fallback);
  });

  it("normalizes Local API, native, and arbitrary thrown errors", () => {
    const local = new LocalApiError(409, {
      code: "revision_conflict",
      message: "Refresh and retry.",
      action: "Reload the resource.",
      retryable: true,
      diagnostic: {
        source: "local-core",
        rawCode: "REVISION_CONFLICT",
        rawMessage: "Revision is stale.",
        rawAction: null,
      },
    });

    expect(toAppFailure(local, fallback)).toEqual({
      ...decodeStableError({
        code: "revision_conflict",
        message: "Refresh and retry.",
        action: "Reload the resource.",
        retryable: true,
        diagnostic: {
          source: "local-core",
          rawCode: "REVISION_CONFLICT",
          rawMessage: "Revision is stale.",
          rawAction: null,
        },
      }),
      status: 409,
    });
    expect(toAppFailure(new Error("private token=abc"), fallback)).toEqual(fallback);
    expect(toAppFailure("private token=abc", fallback)).toEqual(fallback);
  });

  it("formats only the approved failure fields for copy", () => {
    expect(formatFailureForCopy({
      status: 409,
      code: "revision_conflict",
      message: "Refresh and retry.",
      action: "Reload the resource.",
      retryable: true,
      diagnostic: {
        source: "local-core",
        rawCode: "REVISION_CONFLICT",
        rawMessage: "Revision is stale.",
        rawAction: null,
      },
    }, "内容保存失败")).toBe([
      "问题：内容保存失败",
      "说明：Refresh and retry.",
      "处理建议：Reload the resource.",
      "错误代码：revision_conflict",
      "HTTP 状态：409",
      "可重试：是",
      "技术信息（供支持人员定位）",
      "来源：local-core",
      "原始代码：REVISION_CONFLICT",
      "原始说明：Revision is stale.",
    ].join("\n"));
  });

  it("sanitizes copied operation context with the diagnostic boundary", () => {
    const copied = formatFailureForCopy(fallback, "保存 https://private.example token=secret");

    expect(copied).toContain("问题：保存 [REDACTED] token=[REDACTED]");
    expect(copied).not.toContain("private.example");
    expect(copied).not.toContain("token=secret");
  });

  it("does not widen the live failure code contract for historical values", () => {
    expect(normalizeAppFailure({
      status: null,
      code: "feed-host-unavailable",
      message: "Source unavailable.",
      action: null,
      retryable: true,
      diagnostic: null,
    }).code).toBe("request_failed");
  });
});
