// Renderer-side shims that route the local API through the Electron main-process
// broker (the Local Backend's stdio transport) instead of loopback HTTP+WS.
//
// createLocalApiClient accepts injectable `fetch` and `websocketFactory`, so
// these adapters preserve its request interface while changing the transport.
// Auth token + origin are injected authoritatively by the main broker, so the
// shims deliberately drop any renderer-set authorization/origin headers.

import type { FetchLike } from "./local-api-client";
import { recordBestEffortFailure } from "../platform/error-diagnostics";

type LocalBackendBridge = Window["catalystDesktop"]["localBackend"];
type LocalBackendEventPayload = Parameters<Parameters<LocalBackendBridge["onEvent"]>[0]>[0];

// HTTP status codes whose responses must not carry a body.
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);
const MAX_REQUEST_BODY_BYTES = 100 * 1024 * 1024;
const MAX_EVENT_MESSAGE_BYTES = 4 * 1024 * 1024;

function resourceLimitError(): DOMException {
  return new DOMException(
    "Local Backend transport payload exceeds the supported size.",
    "QuotaExceededError",
  );
}

function base64FromBytes(bytes: Uint8Array): string {
  if (bytes.byteLength > MAX_REQUEST_BODY_BYTES) throw resourceLimitError();
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

async function encodeBody(body: BodyInit | null | undefined): Promise<string | null> {
  if (body == null) return null;
  if (typeof body === "string") return base64FromBytes(new TextEncoder().encode(body));
  if (body instanceof Uint8Array) return base64FromBytes(body);
  if (body instanceof ArrayBuffer) return base64FromBytes(new Uint8Array(body));
  if (body instanceof Blob) {
    if (body.size > MAX_REQUEST_BODY_BYTES) throw resourceLimitError();
    return base64FromBytes(new Uint8Array(await body.arrayBuffer()));
  }
  // The local API client only ever sends JSON strings or binary; anything else
  // is coerced to its string form rather than silently dropped.
  return base64FromBytes(new TextEncoder().encode(String(body)));
}

function detachOnAbort<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = () => {
      if (settled) return false;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      return true;
    };
    const resolveOnce = (value: T) => {
      if (settle()) resolve(value);
    };
    const rejectOnce = (error: unknown) => {
      if (settle()) reject(error);
    };
    const onAbort = () => rejectOnce(
      new DOMException("The operation was aborted.", "AbortError"),
    );
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(resolveOnce, rejectOnce);
    if (signal.aborted) onAbort();
  });
}

export function createLocalApiIpcFetch(bridge: LocalBackendBridge): FetchLike {
  return async (input, init = {}) => {
    if (init.signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl);
    const path = `${url.pathname}${url.search}`;
    const method = (init.method ?? "GET").toUpperCase();

    const headers: [string, string][] = [];
    new Headers(init.headers).forEach((value, key) => {
      // The main broker injects authorization + origin authoritatively.
      if (key === "authorization" || key === "origin") return;
      headers.push([key, value]);
    });

    const body = await encodeBody(init.body as BodyInit | null | undefined);
    if (init.signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const requestPromise = bridge.request({ method, path, headers, body });
    const response = init.signal
      ? await detachOnAbort(requestPromise, init.signal)
      : await requestPromise;

    const responseHeaders = new Headers();
    for (const [key, value] of response.headers) responseHeaders.append(key, value);
    const bodyInit = NULL_BODY_STATUS.has(response.status)
      ? null
      : response.body;
    return new Response(bodyInit as BodyInit | null, {
      status: response.status,
      headers: responseHeaders,
    });
  };
}

// Minimal WebSocket stand-in for createEventSocket. connectEvents only touches
// onopen/onmessage/onclose/onerror and close(); message.data is a JSON string of
// either an EventEnvelope or `{kind:"resyncRequired",latest}`.
class LocalBackendEventSocket {
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  #unsubscribe: (() => void) | null;
  #closed = false;
  #acknowledgedLatest: number | null = null;
  #observedLatest: number;
  #expectedSequence: number;

  constructor(bridge: LocalBackendBridge, url: string) {
    const after = Number(new URL(url).searchParams.get("after") ?? "0") || 0;
    this.#observedLatest = after;
    this.#expectedSequence = after + 1;
    this.#unsubscribe = bridge.onEvent((payload) => this.#handle(payload));
    // Subscribe only after the caller has wired handlers. `onopen` means the Local Backend has
    // replayed through the requested cursor and acknowledged the live stream, not merely that
    // the Renderer created this in-memory socket.
    queueMicrotask(async () => {
      if (this.#closed) return;
      try {
        const acknowledgement = await bridge.subscribe(after);
        this.#acknowledgedLatest = acknowledgement.latest;
        this.#maybeOpen();
      } catch (error) {
        // error-policy: best-effort subscription diagnostics cannot replace the onclose-owned reconnect
        recordBestEffortFailure("local-backend.events.subscribe", error);
        if (this.#closed) return;
        this.#closeFrom();
      }
    });
  }

  #handle(payload: LocalBackendEventPayload) {
    if (this.#closed) return;
    if (payload.kind === "event") {
      const sequence = (payload.event as { sequence?: unknown } | null)?.sequence;
      // A healthy subscription is contiguous from the cursor it asked for: the Local Backend
      // replays the journal through that cursor and then streams live, and a journal it can no
      // longer bridge arrives as a resync frame instead. So an event running *ahead* of the
      // expected sequence is never this subscription's. It is the previous one's: closing this
      // socket only drops the Renderer's listener, and the stdio protocol has no cancel frame, so
      // the Local Backend keeps streaming the retired subscription until the next `sub` is
      // processed — and those live frames land on a freshly wired listener before this
      // subscription's replay does. Handing one to `connectEvents` reads as a sequence gap and
      // costs a full authoritative resync, which reconnects, races the same way, and never
      // converges. Drop them; this subscription's replay delivers the same events in order.
      if (
        typeof sequence === "number"
        && Number.isSafeInteger(sequence)
        && sequence > this.#expectedSequence
      ) return;
      if (typeof sequence === "number" && Number.isSafeInteger(sequence)) {
        this.#observedLatest = Math.max(this.#observedLatest, sequence);
        this.#expectedSequence = Math.max(this.#expectedSequence, sequence + 1);
      }
      const data = JSON.stringify(payload.event) as string;
      if (
        typeof sequence === "number"
        && Number.isSafeInteger(sequence)
        && utf8BytesExceed(data, MAX_EVENT_MESSAGE_BYTES)
      ) {
        this.onmessage?.({
          data: JSON.stringify({ kind: "resyncRequired", latest: sequence }),
        });
        this.close();
        return;
      }
      this.onmessage?.({ data });
      this.#maybeOpen();
      return;
    }
    // Mirror the TCP WS, which sends the resync notice and then closes so
    // connectEvents reconnects (with a fresh cursor) after re-hydrating.
    this.onmessage?.({
      data: JSON.stringify({ kind: "resyncRequired", latest: payload.latest }),
    });
    this.close();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.onclose?.();
  }

  #maybeOpen() {
    if (this.#closed
      || this.#acknowledgedLatest === null
      || this.#observedLatest < this.#acknowledgedLatest) return;
    this.#acknowledgedLatest = null;
    this.onopen?.();
  }

  #closeFrom() {
    this.onerror?.();
    this.close();
  }
}

function utf8BytesExceed(value: string, limit: number): boolean {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x7f) bytes += 1;
    else if (codeUnit <= 0x7ff) bytes += 2;
    else if (
      codeUnit >= 0xd800
      && codeUnit <= 0xdbff
      && index + 1 < value.length
      && value.charCodeAt(index + 1) >= 0xdc00
      && value.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
    if (bytes > limit) return true;
  }
  return false;
}

export function createLocalApiIpcWebSocketFactory(
  bridge: LocalBackendBridge,
): (url: string, protocols: string[]) => WebSocket {
  return (url) => new LocalBackendEventSocket(bridge, url) as unknown as WebSocket;
}
