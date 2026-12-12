import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { IntegrationMcpResource } from "../../local-backend/contracts";
import {
  currentOauthAuthorizationUrl,
  useMcpOauthController,
} from "./useMcpOauthController";

const mcp = (authStatus: "notLoggedIn" | "oauth" = "notLoggedIn") => ({
  servers: [{
    name: "docs",
    enabled: true,
    required: false,
    transport: {
      type: "http",
      endpointLabel: "https://mcp.example.com",
      bearerTokenEnvironmentVariable: null,
      headerEnvironmentVariables: {},
    },
    serverName: "Docs",
    serverVersion: "1.0.0",
    authStatus,
    toolNames: [],
    resourceCount: 0,
    resourceTemplateCount: 0,
  }],
  stdioRecipes: [],
}) satisfies IntegrationMcpResource;

describe("useMcpOauthController", () => {
  it("resolves a URL only for the current account authority and attempt", () => {
    const server = mcp().servers[0];
    const attempt = {
      attemptId: 7,
      accountServiceAuthority: "service-1:user-1",
      serverAuthority: JSON.stringify([
        "docs",
        true,
        false,
        ["http", "https://mcp.example.com", null, []],
        "Docs",
        "1.0.0",
      ]),
    };
    const resolved = {
      authorizationUrl: "https://auth.example.com/authorize",
      attempt,
    };

    expect(currentOauthAuthorizationUrl(
      resolved,
      attempt,
      "service-1:user-1",
      server,
    )).toBe(resolved.authorizationUrl);
    expect(currentOauthAuthorizationUrl(
      resolved,
      { ...attempt, attemptId: 8 },
      "service-1:user-1",
      server,
    )).toBeNull();
    expect(currentOauthAuthorizationUrl(
      resolved,
      attempt,
      "service-2:user-2",
      server,
    )).toBeNull();
  });

  it("publishes only a URL resolved for the current authority", async () => {
    const start = vi.fn(async () => ({ authorizationUrl: "https://auth.example" }));
    const { result, rerender } = renderHook(
      ({ authorityKey }) => useMcpOauthController({
        authorityKey,
        mcp: mcp(),
        onStartMcpOauth: start,
      }),
      { initialProps: { authorityKey: "account-a" } },
    );

    await act(() => result.current.start("docs"));
    expect(result.current.authorizationUrls).toEqual({
      docs: "https://auth.example",
    });

    rerender({ authorityKey: "account-b" });
    expect(result.current.authorizationUrls).toEqual({});
  });

  it("rejects late OAuth results and authenticated servers", async () => {
    let resolve!: (value: { authorizationUrl: string }) => void;
    const start = vi.fn(() => new Promise<{ authorizationUrl: string }>(
      (next) => { resolve = next; },
    ));
    const { result, rerender } = renderHook(
      ({ authorityKey, resource }) => useMcpOauthController({
        authorityKey,
        mcp: resource,
        onStartMcpOauth: start,
      }),
      { initialProps: { authorityKey: "account-a", resource: mcp() } },
    );

    void result.current.start("docs");
    rerender({ authorityKey: "account-b", resource: mcp("oauth") });
    resolve({ authorizationUrl: "https://late.example" });
    await waitFor(() => expect(result.current.authorizationUrls).toEqual({}));

    await act(() => result.current.start("docs"));
    expect(start).toHaveBeenCalledOnce();
  });
});
