import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "./bootstrap";
import { LocalApiError } from "../local-api-error";
import {
  createLocalApiTransport,
  type FetchLike,
} from "./local-api-transport";
import {
  createSettingsClient,
  decodeSettingsResource,
  encodeSettingsUpdateRequest,
} from "./settings-client";

const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: "private-capability-token",
} satisfies TcpLocalBackendBootstrap;

describe("SettingsClient", () => {
  it("reads and updates settings through exact safe routes and request bodies", async () => {
    const fetch = vi.fn<FetchLike>(async (_input, init) => jsonResponse({
      revision: init?.method === "POST" ? 2 : 1,
      appearance: { theme: "catalyst-dark", language: "en-US" },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never", sandbox: "readOnly" },
    }));
    const client = createSettingsClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));
    const request = {
      expectedRevision: 1,
      appearance: {
        theme: "catalyst-dark" as const,
        language: "en-US" as const,
      },
      privacy: { showReasoning: false },
      permissions: {
        approvalPolicy: "never" as const,
        sandbox: "readOnly" as const,
      },
      confirmDangerousAccess: false,
    };

    await client.readSettings();
    await client.updateSettings(request, "settings-update-1");

    expect(fetch.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      method: init?.method ?? "GET",
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }))).toEqual([
      {
        path: "/v1/settings",
        method: "GET",
        requestId: null,
        body: undefined,
      },
      {
        path: "/v1/settings",
        method: "POST",
        requestId: "settings-update-1",
        body: {
          ...request,
          appearance: { ...request.appearance, theme: "night" },
        },
      },
    ]);
  });

  it("normalizes inbound themes and maps outbound Cata themes", () => {
    const resource = (theme: string) => ({
      revision: 1,
      appearance: { theme, language: "zh-CN" },
      privacy: { showReasoning: true },
      permissions: { approvalPolicy: "onRequest", sandbox: "workspaceWrite" },
    });

    expect(decodeSettingsResource(resource("catalyst")).appearance.theme).toBe("catalyst");
    expect(decodeSettingsResource(resource("catalyst-dark")).appearance.theme)
      .toBe("catalyst-dark");
    expect(decodeSettingsResource(resource("professional")).appearance.theme)
      .toBe("catalyst");
    expect(decodeSettingsResource(resource("warm")).appearance.theme).toBe("catalyst");
    expect(decodeSettingsResource(resource("clear")).appearance.theme).toBe("catalyst");
    expect(decodeSettingsResource(resource("night")).appearance.theme).toBe("catalyst-dark");
    expect(decodeSettingsResource(resource("system")).appearance.theme).toBe("catalyst");
    expect(decodeSettingsResource(resource("light")).appearance.theme).toBe("catalyst");
    expect(decodeSettingsResource(resource("dark")).appearance.theme).toBe("catalyst-dark");

    const base = {
      expectedRevision: 3,
      privacy: { showReasoning: true } as const,
      permissions: {
        approvalPolicy: "onRequest",
        sandbox: "workspaceWrite",
      } as const,
      confirmDangerousAccess: false,
    };
    const encoded = (theme: "catalyst" | "catalyst-dark") =>
      encodeSettingsUpdateRequest({
        ...base,
        appearance: { theme, language: "zh-CN" },
      }) as { appearance: { theme: string; language: string } };

    expect(encoded("catalyst-dark").appearance.theme).toBe("night");
    expect(encoded("catalyst").appearance.theme).toBe("professional");
    expect(encoded("catalyst")).toMatchObject({
      expectedRevision: 3,
      appearance: { language: "zh-CN" },
      permissions: {
        approvalPolicy: "onRequest",
        sandbox: "workspaceWrite",
      },
    });
  });

  it("rejects malformed settings without echoing unknown values", async () => {
    const marker = "DO_NOT_RENDER_SECRET_MARKER";
    const client = createSettingsClient(createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => jsonResponse({
        revision: 1,
        appearance: { theme: "catalyst-dark", language: "en-US" },
        privacy: { showReasoning: false, token: marker },
        permissions: { approvalPolicy: "never", sandbox: "readOnly" },
      })),
      origin: "http://127.0.0.1:1420",
    }));

    const error = await client.readSettings().catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(LocalApiError);
    expect(error).toMatchObject({ code: "response_contract_invalid" });
    expect(String(error)).not.toContain(marker);
  });

  it("reads and persistently updates native auto-compact settings", async () => {
    const fetch = vi.fn<FetchLike>(async (_input, init) =>
      jsonResponse(init?.method === "POST"
        ? { enabled: false, scope: "total" }
        : {
            enabled: true,
            thresholdTokens: 80_000,
            scope: "bodyAfterPrefix",
          }),
    );
    const client = createSettingsClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await expect(client.readAutoCompactSettings()).resolves.toMatchObject({
      enabled: true,
      thresholdTokens: 80_000,
      scope: "bodyAfterPrefix",
    });
    await client.updateAutoCompactSettings(
      { enabled: false, scope: "total" },
      "settings-1",
    );

    expect(fetch.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      method: init?.method ?? "GET",
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }))).toEqual([
      {
        path: "/v1/context-compaction/settings",
        method: "GET",
        requestId: null,
        body: undefined,
      },
      {
        path: "/v1/context-compaction/settings",
        method: "POST",
        requestId: "settings-1",
        body: { enabled: false, scope: "total" },
      },
    ]);
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}
