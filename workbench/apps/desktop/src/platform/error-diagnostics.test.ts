// Core regression: bounded safe error projection and contained reporting failures.
// Fixture owner/isolation: this file owns bridge/console stubs and restores globals/mocks.
// Trigger: changes to Renderer diagnostic sink or failure projection.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/platform/error-diagnostics.test.ts
// Does not prove Backend authorization, real Desktop or native platform behavior.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LocalApiError,
  markFailureDiagnosticRecorded,
  markLocalApiFailureRecorded,
} from "../local-backend/local-api-error";

import {
  installGlobalErrorDiagnostics,
  invokeAndRecordFailure,
  recordBestEffortFailure,
  recordBestEffortFailureHandler,
  recordBestEffortFailureOrNullHandler,
  recordFailure,
  recordFailureHandler,
  recordFailureOrNullHandler,
  recordLocalApiFailure,
  recordUnexpectedFailure,
} from "./error-diagnostics";

const bridge = {
  record: vi.fn(async () => undefined),
};

const safeErrorFixture = JSON.parse(readFileSync(resolve(
  process.cwd(),
  "../../crates/local-api/tests/fixtures/safe-error-contract.json",
), "utf8")) as {
  expectedStableBody: Parameters<typeof recordLocalApiFailure>[1];
  expectedRendererRecord: Parameters<Window["catalystDesktop"]["diagnostics"]["record"]>[0];
};

afterEach(() => {
  vi.unstubAllGlobals();
  bridge.record.mockClear();
});

describe("renderer error diagnostics", () => {
  it("never throws when the synchronous bridge and console fallback both fail", () => {
    vi.stubGlobal("catalystDesktop", {
      diagnostics: { record: vi.fn(() => { throw new Error("bridge unavailable"); }) },
    });
    vi.spyOn(console, "error").mockImplementation(() => {
      throw new Error("console unavailable");
    });

    expect(() => recordFailure("renderer.sink.sync", new Error("original"))).not.toThrow();
  });

  it("does not create an unhandled rejection when the async bridge and console fallback fail", async () => {
    vi.stubGlobal("catalystDesktop", {
      diagnostics: { record: vi.fn(async () => { throw new Error("bridge unavailable"); }) },
    });
    const fallback = vi.spyOn(console, "error").mockImplementation(() => {
      throw new Error("console unavailable");
    });

    recordFailure("renderer.sink.async", new Error("original"));
    await vi.waitFor(() => expect(fallback).toHaveBeenCalledOnce());
  });

  it("does not record a generic rejection already owned by another renderer layer", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });
    const error = new Error("thumbnail decode failed");
    markFailureDiagnosticRecorded(error);

    recordFailure("thumbnail.status-owner", error);
    await Promise.resolve();

    expect(bridge.record).not.toHaveBeenCalled();
  });

  it("does not record a Local API rejection already owned by its transport", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });
    const error = new LocalApiError(503, {
      code: "runtime_unavailable",
      message: "The runtime is unavailable.",
    });
    markLocalApiFailureRecorded(error);

    recordFailure("runtime.status-owner", error);
    await Promise.resolve();

    expect(bridge.record).not.toHaveBeenCalled();
  });

  it("does not re-record a normalized Local API failure at a UI boundary", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });
    const error = new LocalApiError(401, {
      code: "invalid_credentials",
      message: "Remote message that must stay transport-owned.",
    });

    recordUnexpectedFailure("account.login", error);
    await Promise.resolve();

    expect(bridge.record).not.toHaveBeenCalled();
  });

  it("records global errors without preventing the original event", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });
    const remove = installGlobalErrorDiagnostics();
    const event = new ErrorEvent("error", { error: new Error("private stack") });

    expect(window.dispatchEvent(event)).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith({
      level: "error",
      source: "renderer",
      operation: "window.error",
      code: "renderer_failure",
      message: "The Renderer operation failed without a structured cause.",
    });

    remove();
  });

  it("records unhandled rejections without preventing the original event", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });
    const remove = installGlobalErrorDiagnostics();
    const event = new PromiseRejectionEvent("unhandledrejection", {
      promise: Promise.resolve(),
      reason: new Error("private rejection"),
    });

    expect(window.dispatchEvent(event)).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith(expect.objectContaining({
      level: "error",
      source: "renderer",
      operation: "window.unhandledrejection",
      code: "renderer_failure",
    }));

    remove();
  });

  it("records best-effort failures as warnings", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });

    recordBestEffortFailure("alert-sound.play", new Error("private audio failure"));

    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith({
      level: "warn",
      source: "renderer",
      operation: "alert-sound.play",
      code: "renderer_failure",
      message: "The Renderer operation failed without a structured cause.",
    });
  });

  it("creates an exact warning handler for best-effort rejected promises", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });

    recordBestEffortFailureHandler("preview.cleanup")(new Error("private cleanup failure"));

    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      operation: "preview.cleanup",
    }));
  });

  it("creates an exact operation handler for status-owned rejected promises", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });

    recordFailureHandler("meeting.history.select")(new Error("private selection failure"));

    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith(expect.objectContaining({
      level: "error",
      operation: "meeting.history.select",
      code: "renderer_failure",
    }));
  });

  it("records a synchronous callback throw with the exact invocation operation", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });

    expect(() => invokeAndRecordFailure("automation.editor.submit", () => {
      throw new Error("private synchronous failure");
    })).not.toThrow();

    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith(expect.objectContaining({
      operation: "automation.editor.submit",
      level: "error",
    }));
  });

  it("records and preserves an explicit null fallback for optional reads", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });

    expect(recordFailureOrNullHandler("runtime.optional-read")(new Error("private"))).toBeNull();

    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
  });

  it("records optional best-effort reads as warnings and preserves the null fallback", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });

    expect(recordBestEffortFailureOrNullHandler("runtime.optional-read")(new Error("private"))).toBeNull();

    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      operation: "runtime.optional-read",
    }));
  });

  it("preserves structured Local API failures with an IPC-safe operation", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });

    recordLocalApiFailure("POST /v1/account/login", {
      status: 401,
      code: "_future",
      message: "A future failure occurred.",
      action: "Retry the request.",
      retryable: false,
      diagnostic: {
        source: "runtime",
        rawCode: "_future",
        rawMessage: "A future runtime failure occurred.",
        rawAction: null,
      },
    });

    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith({
      level: "error",
      source: "runtime",
      operation: "local-api.post",
      status: 401,
      code: "_future",
      message: "A future failure occurred.",
      action: "Retry the request.",
      retryable: false,
      diagnostic: {
        rawCode: "_future",
        rawMessage: "A future runtime failure occurred.",
      },
    });
  });

  it("classifies Local API reads by safe resource without recording dynamic path data", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });

    recordLocalApiFailure(
      "GET /v1/file-roots/thread/private-thread-id/files?directory=private/path",
      {
        status: 502,
        code: "response_contract_invalid",
        message: "Cata Local Backend returned an unsupported response.",
        action: "Restart Cata with the pinned runtime.",
        retryable: false,
        diagnostic: null,
      },
    );

    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith(expect.objectContaining({
      operation: "local-api.get.file-roots",
    }));
    expect(JSON.stringify(bridge.record.mock.calls[0])).not.toContain("private-thread-id");
    expect(JSON.stringify(bridge.record.mock.calls[0])).not.toContain("private/path");
  });

  it("omits an incompatible raw code without dropping the safe failure", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });

    recordLocalApiFailure("GET /v1/runtime", {
      status: 502,
      code: "upstream_failure",
      message: "The upstream request failed.",
      action: null,
      retryable: true,
      diagnostic: {
        source: "runtime",
        rawCode: "HTTP-401",
        rawMessage: "The upstream request was rejected.",
        rawAction: "Retry after signing in.",
      },
    });

    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith({
      level: "error",
      source: "runtime",
      operation: "local-api.get",
      status: 502,
      code: "upstream_failure",
      message: "The upstream request failed.",
      retryable: true,
      diagnostic: {
        rawMessage: "The upstream request was rejected.",
        rawAction: "Retry after signing in.",
      },
    });
  });

  it("records the shared safe-error fixture with exact status and retryability", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });

    recordLocalApiFailure("POST /v1/account/login", safeErrorFixture.expectedStableBody);

    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    expect(bridge.record).toHaveBeenCalledWith(safeErrorFixture.expectedRendererRecord);
  });

  it("installs one listener pair and removes both listeners", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });
    const remove = installGlobalErrorDiagnostics();
    expect(installGlobalErrorDiagnostics()).toBe(remove);

    window.dispatchEvent(new ErrorEvent("error", { error: new Error("private") }));
    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());
    remove();
    window.dispatchEvent(new Event("error"));
    await Promise.resolve();

    expect(bridge.record).toHaveBeenCalledOnce();
  });

  it("keeps a replacement installation when an old disposer runs again", async () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: bridge });
    const removeA = installGlobalErrorDiagnostics();
    removeA();
    const removeB = installGlobalErrorDiagnostics();

    removeA();
    expect(installGlobalErrorDiagnostics()).toBe(removeB);
    window.dispatchEvent(new ErrorEvent("error", { error: new Error("private") }));
    await vi.waitFor(() => expect(bridge.record).toHaveBeenCalledOnce());

    removeB();
    window.dispatchEvent(new Event("error"));
    await Promise.resolve();
    expect(bridge.record).toHaveBeenCalledOnce();
  });
});
