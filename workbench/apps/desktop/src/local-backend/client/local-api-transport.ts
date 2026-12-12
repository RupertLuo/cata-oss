import {
  localApiCapabilityToken,
  type LocalApiBootstrap,
} from "./bootstrap";
import { decodeStableError, toAppFailure } from "../app-failure";
import {
  LocalApiError,
  markLocalApiFailureRecorded,
} from "../local-api-error";

const WECHAT_ASSET_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

export type Decoder<T> = (value: unknown, response: Response) => T;

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type WebSocketFactory = (url: string, protocols: string[]) => WebSocket;

export interface LocalApiClientOptions {
  fetch?: FetchLike;
  origin: string;
  websocketFactory?: WebSocketFactory;
  onFailure?: (operation: string, failure: import("../app-failure").AppFailure) => void;
}

export interface LocalApiTransport {
  request<T>(
    path: string,
    init?: RequestInit,
    decode?: Decoder<T>,
  ): Promise<T>;
  mutation<T>(
    path: string,
    method: "POST" | "PUT" | "DELETE",
    requestId: string,
    body?: unknown,
    decode?: Decoder<T>,
  ): Promise<T>;
  requestBlob(
    path: string,
    maximumBytes?: number,
    acceptedContentTypes?: readonly string[],
  ): Promise<Blob>;
  createEventSocket(after?: number): WebSocket;
}

export function createLocalApiTransport(
  bootstrap: LocalApiBootstrap,
  options: LocalApiClientOptions,
): LocalApiTransport {
  const httpBase = `http://${bootstrap.address}`;
  const websocketBase = `ws://${bootstrap.address}`;
  const fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const websocketFactory =
    options.websocketFactory
    ?? ((url: string, protocols: string[]) => new WebSocket(url, protocols));
  const capabilityToken = localApiCapabilityToken(bootstrap);

  async function request<T>(
    path: string,
    init: RequestInit = {},
    decode?: Decoder<T>,
  ): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("accept", "application/json");
    headers.set("authorization", `Bearer ${capabilityToken}`);
    headers.set("origin", options.origin);
    if (init.body !== undefined) {
      headers.set("content-type", "application/json");
    }

    let response: Response;
    try {
      response = await fetch(`${httpBase}${path}`, { ...init, headers });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throwFailure(methodPath(init.method, path), LocalApiError.network());
    }

    let value: unknown;
    try {
      value = await parseJson(response);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      return throwFailure(methodPath(init.method, path), error);
    }
    if (!response.ok) {
      throwFailure(methodPath(init.method, path), new LocalApiError(response.status, decodeStableError(value)));
    }
    try {
      return decode ? decode(value, response) : value as T;
    } catch (error) {
      return throwFailure(methodPath(init.method, path), error);
    }
  }

  function mutation<T>(
    path: string,
    method: "POST" | "PUT" | "DELETE",
    requestId: string,
    body?: unknown,
    decode?: Decoder<T>,
  ): Promise<T> {
    const headers = new Headers();
    if (requestId) {
      headers.set("x-catalyst-request-id", requestId);
    }
    return request<T>(
      path,
      {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      decode,
    );
  }

  async function requestBlob(
    path: string,
    maximumBytes = 20 * 1024 * 1024,
    acceptedContentTypes: readonly string[] = [...WECHAT_ASSET_CONTENT_TYPES],
  ): Promise<Blob> {
    const allowedContentTypes = new Set(acceptedContentTypes);
    const headers = new Headers();
    headers.set("accept", acceptedContentTypes.join(", "));
    headers.set("authorization", `Bearer ${capabilityToken}`);
    headers.set("origin", options.origin);
    let response: Response;
    try {
      response = await fetch(`${httpBase}${path}`, { headers });
    } catch {
      throwFailure(`GET ${path}`, LocalApiError.network());
    }
    if (!response.ok) {
      let body: unknown;
      try {
        body = await parseJson(response);
      } catch (error) {
        return throwFailure(`GET ${path}`, error);
      }
      throwFailure(`GET ${path}`, new LocalApiError(response.status, decodeStableError(body)));
    }
    const contentType = response.headers.get("content-type")?.split(";", 1)[0];
    if (!contentType || !allowedContentTypes.has(contentType)) {
      throwFailure(`GET ${path}`, LocalApiError.contract());
    }
    let blob: Blob;
    try {
      blob = await response.blob();
    } catch (error) {
      return throwFailure(`GET ${path}`, error);
    }
    if (blob.size > maximumBytes) throwFailure(`GET ${path}`, LocalApiError.contract());
    return blob.type === contentType ? blob : blob.slice(0, blob.size, contentType);
  }

  function throwFailure(operation: string, error: unknown): never {
    const fallback = LocalApiError.contract();
    const failure = toAppFailure(error, fallback);
    const rejection = error instanceof LocalApiError
      ? error
      : new LocalApiError(failure.status ?? fallback.status, failure);
    if (options.onFailure) {
      try {
        options.onFailure(operation, failure);
        markLocalApiFailureRecorded(rejection);
      } catch {
        reportLocalApiDiagnosticSinkFailure();
      }
    }
    throw rejection;
  }

  return {
    request,
    mutation,
    requestBlob,
    createEventSocket: (after = 0) =>
      websocketFactory(`${websocketBase}/v1/events?after=${cursor(after)}`, [
        "catalyst-v1",
        `catalyst-auth.${capabilityToken}`,
      ]),
  };
}

function reportLocalApiDiagnosticSinkFailure(): void {
  try {
    console.error("[catalyst-diagnostics] local-api.on-failure:diagnostic_sink_failed");
  } catch {
    // The callback and its static fallback both failed; preserve the exact LocalApiError rejection.
  }
}

async function parseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    if (!response.ok) {
      return {};
    }
    throw new LocalApiError(response.status, {
      ...decodeStableError({
        code: "invalid_response",
        message: "Cata Local Backend returned an invalid response.",
        action: "Reconnect the desktop service.",
      }),
    });
  }
}

function methodPath(method: string | undefined, path: string): string {
  return `${method ?? "GET"} ${path}`;
}

function cursor(value: number): string {
  return String(Math.max(0, Math.trunc(value)));
}
