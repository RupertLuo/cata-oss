import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "./bootstrap";
import {
  isLocalApiFailureRecorded,
  LocalApiError,
} from "../local-api-error";
import {
  createLocalApiTransport,
  type FetchLike,
} from "./local-api-transport";

const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: "private-capability-token",
} satisfies TcpLocalBackendBootstrap;

const safeErrorFixture = JSON.parse(readFileSync(resolve(
  process.cwd(),
  "../../crates/local-api/tests/fixtures/safe-error-contract.json",
), "utf8")) as {
  expectedStableBody: {
    status: number;
    code: string;
    message: string;
    action: string;
    retryable: boolean;
    diagnostic: {
      source: "runtime";
      rawCode: string;
      rawMessage: string;
      rawAction: string;
    };
  };
};

describe("LocalApiTransport", () => {
  it("passes the successful Response to the decoder", async () => {
    const decode = vi.fn((_value: unknown, response: Response) => response.status);
    const transport = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => jsonResponse({ ok: true }, 201)),
      origin: "http://127.0.0.1:1420",
    });

    await expect(transport.request("/v1/resource", {}, decode)).resolves.toBe(201);
    expect(decode).toHaveBeenCalledOnce();
  });

  it("sets authorization, origin, accept and request-id headers", async () => {
    const fetch = vi.fn<FetchLike>(async () => jsonResponse({ ok: true }));
    const transport = createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    });

    await transport.request("/v1/resource");
    await transport.mutation(
      "/v1/resource",
      "POST",
      "request-1",
      { value: "payload" },
    );

    expect(fetch.mock.calls.map(([input, init]) => {
      const headers = new Headers(init?.headers);
      return {
        url: String(input),
        method: init?.method ?? "GET",
        accept: headers.get("accept"),
        authorization: headers.get("authorization"),
        origin: headers.get("origin"),
        requestId: headers.get("x-catalyst-request-id"),
        contentType: headers.get("content-type"),
        body: init?.body,
      };
    })).toEqual([
      {
        url: "http://127.0.0.1:43123/v1/resource",
        method: "GET",
        accept: "application/json",
        authorization: "Bearer private-capability-token",
        origin: "http://127.0.0.1:1420",
        requestId: null,
        contentType: null,
        body: undefined,
      },
      {
        url: "http://127.0.0.1:43123/v1/resource",
        method: "POST",
        accept: "application/json",
        authorization: "Bearer private-capability-token",
        origin: "http://127.0.0.1:1420",
        requestId: "request-1",
        contentType: "application/json",
        body: JSON.stringify({ value: "payload" }),
      },
    ]);
  });

  it("maps fetch rejection to LocalApiError.network unless aborted", async () => {
    const onFailure = vi.fn();
    const network = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => {
        throw new Error("private transport details");
      }),
      origin: "http://127.0.0.1:1420",
      onFailure,
    });
    await expect(network.request("/v1/resource")).rejects.toMatchObject({
      status: 0,
      code: "network_unavailable",
    });

    const abort = new AbortController();
    const aborted = new DOMException("The operation was aborted.", "AbortError");
    abort.abort();
    const cancellation = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => {
        throw aborted;
      }),
      origin: "http://127.0.0.1:1420",
    });

    await expect(cancellation.request("/v1/resource", {
      signal: abort.signal,
    })).rejects.toBe(aborted);
  });

  it("throws the stable Local Backend error body for non-2xx responses", async () => {
    const onFailure = vi.fn();
    const transport = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => jsonResponse({
        code: "revision_conflict",
        message: "Refresh and retry.",
        action: "Reload the resource.",
      }, 409)),
      origin: "http://127.0.0.1:1420",
      onFailure,
    });

    const error = await transport.request("/v1/resource").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LocalApiError);
    expect(error).toMatchObject({
      status: 409,
      code: "revision_conflict",
      message: "Refresh and retry.",
      action: "Reload the resource.",
    });
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith("GET /v1/resource", {
      status: 409,
      code: "revision_conflict",
      message: "Refresh and retry.",
      action: "Reload the resource.",
      retryable: null,
      diagnostic: null,
    });
    expect(isLocalApiFailureRecorded(error)).toBe(true);
  });

  it("preserves the shared safe-error fields and records the exact rejection once", async () => {
    const onFailure = vi.fn();
    const { status, ...body } = safeErrorFixture.expectedStableBody;
    const transport = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => jsonResponse(body, status)),
      origin: "http://127.0.0.1:1420",
      onFailure,
    });

    const error = await transport.request("/v1/account/login").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LocalApiError);
    expect(error).toMatchObject(safeErrorFixture.expectedStableBody);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledWith(
      "GET /v1/account/login",
      safeErrorFixture.expectedStableBody,
    );
    expect(isLocalApiFailureRecorded(error)).toBe(true);
  });

  it("reports invalid successful JSON responses before rejecting them", async () => {
    const onFailure = vi.fn();
    const transport = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => new Response("not json", { status: 200 })),
      origin: "http://127.0.0.1:1420",
      onFailure,
    });

    await expect(transport.request("/v1/resource")).rejects.toMatchObject({
      code: "invalid_response",
    });
    expect(onFailure).toHaveBeenCalledWith("GET /v1/resource", {
      status: 200,
      code: "invalid_response",
      message: "Cata Local Backend returned an invalid response.",
      action: "Reconnect the desktop service.",
      retryable: null,
      diagnostic: null,
    });
  });

  it("normalizes decoder and response body read failures before rejecting", async () => {
    const decoderFailure = vi.fn();
    const decoder = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => jsonResponse({ ok: true })),
      origin: "http://127.0.0.1:1420",
      onFailure: decoderFailure,
    });
    await expect(decoder.request("/v1/resource", {}, () => {
      throw new Error("private response contents");
    })).rejects.toMatchObject({ code: "response_contract_invalid" });
    expect(decoderFailure).toHaveBeenCalledTimes(1);

    const textFailure = vi.fn();
    const unreadable = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => { throw new Error("private response contents"); },
      }) as unknown as Response),
      origin: "http://127.0.0.1:1420",
      onFailure: textFailure,
    });
    await expect(unreadable.request("/v1/resource")).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
    expect(textFailure).toHaveBeenCalledTimes(1);
  });

  it("preserves body-read AbortError identity without reporting a failure", async () => {
    const abort = new AbortController();
    const aborted = new DOMException("The operation was aborted.", "AbortError");
    const onFailure = vi.fn();
    let rejectText: ((error: unknown) => void) | undefined;
    let bodyReadStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { bodyReadStarted = resolve; });
    const transport = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => ({
        ok: true,
        status: 200,
        text: () => new Promise<never>((_resolve, reject) => {
          rejectText = reject;
          bodyReadStarted?.();
        }),
      }) as unknown as Response),
      origin: "http://127.0.0.1:1420",
      onFailure,
    });

    const pending = transport.request("/v1/resource", { signal: abort.signal });
    await started;
    abort.abort();
    rejectText?.(aborted);

    await expect(pending).rejects.toBe(aborted);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("reports blob read failures and isolates callback exceptions", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {
      throw new Error("console unavailable");
    });
    const callback = vi.fn(() => { throw new Error("sink failed"); });
    const transport = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/png" }),
        blob: async () => { throw new Error("private blob contents"); },
      }) as unknown as Response),
      origin: "http://127.0.0.1:1420",
      onFailure: callback,
    });

    const error = await transport.requestBlob("/v1/asset").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalApiError);
    expect(error).toMatchObject({ code: "response_contract_invalid" });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(isLocalApiFailureRecorded(error)).toBe(false);
  });

  it("creates the event socket with the current sequence protocol", () => {
    const socket = {} as WebSocket;
    const websocketFactory = vi.fn(() => socket);
    const transport = createLocalApiTransport(bootstrap, {
      fetch: vi.fn(),
      origin: "http://127.0.0.1:1420",
      websocketFactory,
    });

    expect(transport.createEventSocket(41)).toBe(socket);
    expect(websocketFactory).toHaveBeenCalledWith(
      "ws://127.0.0.1:43123/v1/events?after=41",
      [
        "catalyst-v1",
        "catalyst-auth.private-capability-token",
      ],
    );
  });

  it("rejects blobs above the exact maximum byte limit", async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(
      new Uint8Array([1, 2, 3]),
      { headers: { "content-type": "image/png" } },
    ));
    const transport = createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    });

    await expect(transport.requestBlob("/v1/asset", 3)).resolves.toMatchObject({
      size: 3,
      type: "image/png",
    });
    await expect(transport.requestBlob("/v1/asset", 2)).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("accept")).toBe("image/jpeg, image/png, image/gif, image/webp");
    expect(headers.get("authorization")).toBe("Bearer private-capability-token");
    expect(headers.get("origin")).toBe("http://127.0.0.1:1420");
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
