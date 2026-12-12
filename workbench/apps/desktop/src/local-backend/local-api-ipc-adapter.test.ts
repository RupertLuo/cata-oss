import { describe, expect, it, vi } from "vitest";

import {
  createLocalApiIpcFetch,
  createLocalApiIpcWebSocketFactory,
} from "./local-api-ipc-adapter";

type LocalBackendBridge = Window["catalystDesktop"]["localBackend"];
type EventCallback = Parameters<LocalBackendBridge["onEvent"]>[0];
type RequestDescriptor = Parameters<LocalBackendBridge["request"]>[0];

function bytesFromText(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function bridge(overrides: Partial<LocalBackendBridge> = {}) {
  return {
    request: vi.fn(async () => ({
      status: 200,
      headers: [["content-type", "application/json"]] as [string, string][],
      body: bytesFromText(JSON.stringify({ ok: "是" })),
    })),
    subscribe: vi.fn(async () => ({ serviceInstanceId: "service-1", latest: 0 })),
    businessReady: vi.fn(),
    onEvent: vi.fn(() => vi.fn()),
    ...overrides,
  } satisfies LocalBackendBridge;
}

describe("Local Backend renderer transport", () => {
  it("encodes JSON bytes and strips renderer-controlled auth headers", async () => {
    const captured: { descriptor?: RequestDescriptor } = {};
    const localBackend = bridge({
      request: vi.fn(async (descriptor) => {
        captured.descriptor = descriptor;
        return {
          status: 200,
          headers: [["content-type", "application/json"]] as [string, string][],
          body: bytesFromText(JSON.stringify({ ok: "是" })),
        };
      }),
    });
    const body = JSON.stringify({ language: "中文" });
    const response = await createLocalApiIpcFetch(localBackend)(
      "http://stdio.invalid:0/v1/settings?view=runtime",
      {
        method: "POST",
        headers: {
          authorization: "Bearer renderer-must-not-forward",
          origin: "http://renderer-must-not-forward",
          "content-type": "application/json",
        },
        body,
      },
    );

    expect(localBackend.request).toHaveBeenCalledWith(expect.objectContaining({
      method: "POST",
      path: "/v1/settings?view=runtime",
    }));
    const descriptor = captured.descriptor;
    expect(descriptor).toBeDefined();
    if (!descriptor) throw new Error("request descriptor was not captured");
    expect(descriptor.headers).not.toEqual(expect.arrayContaining([
      expect.arrayContaining(["authorization"]),
      expect.arrayContaining(["origin"]),
    ]));
    expect(new TextDecoder().decode(Uint8Array.from(
      atob(descriptor.body ?? ""),
      (character) => character.charCodeAt(0),
    ))).toBe(body);
    expect(await response.json()).toEqual({ ok: "是" });
  });

  it("returns a null body for status codes that forbid response bodies", async () => {
    const localBackend = bridge({
      request: vi.fn(async () => ({
        status: 204,
        headers: [],
        body: bytesFromText("must-be-ignored"),
      })),
    });

    const response = await createLocalApiIpcFetch(localBackend)(
      "http://stdio.invalid:0/v1/settings",
    );

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it("rejects an oversized request body before reading or dispatching it", async () => {
    const localBackend = bridge();
    const body = new Blob(["x"]);
    Object.defineProperty(body, "size", { value: (100 * 1024 * 1024) + 1 });
    const arrayBuffer = vi.spyOn(body, "arrayBuffer");

    await expect(createLocalApiIpcFetch(localBackend)(
      "http://stdio.invalid:0/v1/ppt-pro/files",
      { method: "POST", body },
    )).rejects.toMatchObject({
      message: "Local Backend transport payload exceeds the supported size.",
      name: "QuotaExceededError",
    });
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(localBackend.request).not.toHaveBeenCalled();
  });

  it("passes Main-validated response bytes directly to Fetch", async () => {
    const localBackend = bridge({
      request: vi.fn(async () => ({
        status: 200,
        headers: [],
        body: bytesFromText("response bytes"),
      })),
    });

    const response = await createLocalApiIpcFetch(localBackend)(
      "http://stdio.invalid:0/v1/settings",
    );

    expect(await response.text()).toBe("response bytes");
  });

  it("rejects requests aborted before or after dispatch", async () => {
    const request = vi.fn(() => new Promise<never>(() => {}));
    const localBackend = bridge({ request });
    const fetch = createLocalApiIpcFetch(localBackend);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(fetch("http://stdio.invalid:0/v1/settings", {
      signal: alreadyAborted.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(request).not.toHaveBeenCalled();

    const abortAfterDispatch = new AbortController();
    const removeEventListener = vi.spyOn(abortAfterDispatch.signal, "removeEventListener");
    const pending = fetch("http://stdio.invalid:0/v1/settings", {
      signal: abortAfterDispatch.signal,
    });
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    abortAfterDispatch.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(removeEventListener).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it.each(["resolve", "reject"] as const)(
    "keeps a dispatched bridge request detached when it later %ss",
    async (lateOutcome) => {
      let resolveRequest!: (
        response: Awaited<ReturnType<LocalBackendBridge["request"]>>,
      ) => void;
      let rejectRequest!: (error: unknown) => void;
      const requestResult = new Promise<Awaited<ReturnType<LocalBackendBridge["request"]>>>(
        (resolve, reject) => {
          resolveRequest = resolve;
          rejectRequest = reject;
        },
      );
      const request = vi.fn(() => requestResult);
      const localBackend = bridge({ request });
      const controller = new AbortController();
      const fulfilled = vi.fn();
      const rejected = vi.fn();
      const pending = createLocalApiIpcFetch(localBackend)(
        "http://stdio.invalid:0/v1/settings",
        { signal: controller.signal },
      );
      const observed = pending.then(fulfilled, rejected);
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());

      controller.abort();
      await observed;
      expect(rejected).toHaveBeenCalledOnce();
      expect(rejected.mock.calls[0][0]).toMatchObject({ name: "AbortError" });

      if (lateOutcome === "resolve") {
        resolveRequest({
          status: 200,
          headers: [],
          body: bytesFromText("late response must not be consumed"),
        });
      } else {
        rejectRequest(new Error("late bridge failure"));
      }
      await Promise.resolve();
      await Promise.resolve();

      expect(fulfilled).not.toHaveBeenCalled();
      expect(rejected).toHaveBeenCalledOnce();
    },
  );

  it("removes the abort listener when the bridge request settles first", async () => {
    const controller = new AbortController();
    const removeEventListener = vi.spyOn(controller.signal, "removeEventListener");

    await expect(createLocalApiIpcFetch(bridge())(
      "http://stdio.invalid:0/v1/settings",
      { signal: controller.signal },
    )).resolves.toBeInstanceOf(Response);
    expect(removeEventListener).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("does not dispatch when abort happens during asynchronous body encoding", async () => {
    let release!: (value: ArrayBuffer) => void;
    const encoded = new Promise<ArrayBuffer>((resolve) => { release = resolve; });
    const body = new Blob(["payload"]);
    vi.spyOn(body, "arrayBuffer").mockReturnValue(encoded);
    const localBackend = bridge();
    const controller = new AbortController();

    const request = createLocalApiIpcFetch(localBackend)(
      "http://stdio.invalid:0/v1/settings",
      { method: "POST", body, signal: controller.signal },
    );
    await vi.waitFor(() => expect(body.arrayBuffer).toHaveBeenCalledOnce());
    controller.abort();
    release(new ArrayBuffer(0));

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(localBackend.request).not.toHaveBeenCalled();
  });

  it("subscribes from the cursor, forwards events, and closes after resync", async () => {
    const events: { callback?: EventCallback } = {};
    const unsubscribe = vi.fn();
    let acknowledge!: () => void;
    const subscribed = new Promise<{ serviceInstanceId: string; latest: number }>((resolve) => {
      acknowledge = () => resolve({ serviceInstanceId: "service-1", latest: 41 });
    });
    const localBackend = bridge({
      subscribe: vi.fn(() => subscribed),
      onEvent: vi.fn((callback) => {
        events.callback = callback;
        return unsubscribe;
      }),
    });
    const socket = createLocalApiIpcWebSocketFactory(localBackend)(
      "ws://stdio.invalid:0/v1/events?after=41",
      [],
    );
    const onopen = vi.fn();
    const onmessage = vi.fn();
    const onclose = vi.fn();
    socket.onopen = onopen;
    socket.onmessage = onmessage;
    socket.onclose = onclose;

    await vi.waitFor(() => expect(localBackend.subscribe).toHaveBeenCalledWith(41));
    expect(onopen).not.toHaveBeenCalled();
    acknowledge();

    await vi.waitFor(() => {
      expect(onopen).toHaveBeenCalledOnce();
    });

    expect(events.callback).toBeDefined();
    events.callback?.({ kind: "event", event: { sequence: 42 } });
    events.callback?.({ kind: "resync", latest: 50 });

    expect(onmessage.mock.calls.map(([message]) => message.data)).toEqual([
      JSON.stringify({ sequence: 42 }),
      JSON.stringify({ kind: "resyncRequired", latest: 50 }),
    ]);
    expect(onclose).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("ignores a retired subscription's frames that run ahead of the requested cursor", () => {
    const events: { callback?: EventCallback } = {};
    const localBackend = bridge({
      onEvent: vi.fn((callback) => {
        events.callback = callback;
        return vi.fn();
      }),
    });
    const socket = createLocalApiIpcWebSocketFactory(localBackend)(
      "ws://stdio.invalid:0/v1/events?after=41",
      [],
    );
    const onmessage = vi.fn();
    socket.onmessage = onmessage;

    // Closing the previous socket does not cancel its Local Backend subscription, so its live
    // frames arrive on this listener before this subscription's replay. Forwarding one would read
    // as a sequence gap and cost a full authoritative resync.
    events.callback?.({ kind: "event", event: { sequence: 60 } });
    events.callback?.({ kind: "event", event: { sequence: 61 } });
    expect(onmessage).not.toHaveBeenCalled();

    // The replay this subscription asked for is contiguous from the cursor and must be forwarded,
    // including the events the retired subscription had already streamed.
    events.callback?.({ kind: "event", event: { sequence: 42 } });
    events.callback?.({ kind: "event", event: { sequence: 43 } });
    expect(onmessage.mock.calls.map(([message]) => message.data)).toEqual([
      JSON.stringify({ sequence: 42 }),
      JSON.stringify({ sequence: 43 }),
    ]);
  });

  it("replaces an oversized event with a sequenced resync notice and closes", () => {
    const events: { callback?: EventCallback } = {};
    const unsubscribe = vi.fn();
    const localBackend = bridge({
      onEvent: vi.fn((callback) => {
        events.callback = callback;
        return unsubscribe;
      }),
    });
    const socket = createLocalApiIpcWebSocketFactory(localBackend)(
      "ws://stdio.invalid:0/v1/events?after=41",
      [],
    );
    const onmessage = vi.fn();
    const onclose = vi.fn();
    socket.onmessage = onmessage;
    socket.onclose = onclose;

    events.callback?.({
      kind: "event",
      event: {
        sequence: 42,
        payload: "汉".repeat(Math.ceil((4 * 1024 * 1024) / 3)),
      },
    });

    expect(onmessage).toHaveBeenCalledOnce();
    expect(onmessage).toHaveBeenCalledWith({
      data: JSON.stringify({ kind: "resyncRequired", latest: 42 }),
    });
    expect(onclose).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("does not open until every replay event through the acknowledged cursor is delivered", async () => {
    const events: { callback?: EventCallback } = {};
    const localBackend = bridge({
      subscribe: vi.fn(async () => ({ serviceInstanceId: "service-1", latest: 43 })),
      onEvent: vi.fn((callback) => {
        events.callback = callback;
        return vi.fn();
      }),
    });
    const socket = createLocalApiIpcWebSocketFactory(localBackend)(
      "ws://stdio.invalid:0/v1/events?after=41",
      [],
    );
    const onopen = vi.fn();
    const onmessage = vi.fn();
    socket.onopen = onopen;
    socket.onmessage = onmessage;

    await vi.waitFor(() => expect(localBackend.subscribe).toHaveBeenCalledOnce());
    expect(onopen).not.toHaveBeenCalled();
    events.callback?.({ kind: "event", event: { sequence: 42 } });
    expect(onopen).not.toHaveBeenCalled();
    events.callback?.({ kind: "event", event: { sequence: 43 } });

    expect(onopen).toHaveBeenCalledOnce();
    expect(onmessage).toHaveBeenCalledTimes(2);
  });
});
