import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "./bootstrap";
import { createAccountClient } from "./account-client";
import { decodeAccountSnapshot } from "../contracts/account";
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

describe("AccountClient", () => {
  it.each([
    ["register start", (client: ReturnType<typeof createAccountClient>) =>
      client.registerStart({
        name: "New User",
        email: "new@example.com",
        password: "register-secret",
      }, "register-start-status")],
    ["register verify", (client: ReturnType<typeof createAccountClient>) =>
      client.registerVerify({
        email: "new@example.com",
        otp: "123456",
      }, "register-verify-status")],
    ["password reset start", (client: ReturnType<typeof createAccountClient>) =>
      client.passwordResetStart({
        email: "old@example.com",
      }, "password-reset-start-status")],
    ["password reset complete", (client: ReturnType<typeof createAccountClient>) =>
      client.passwordResetComplete({
        email: "old@example.com",
        otp: "654321",
        password: "replacement-secret",
      }, "password-reset-complete-status")],
  ] as const)("accepts only HTTP 204 for %s", async (_name, invoke) => {
    for (const status of [204, 200, 201] as const) {
      const client = createAccountClient(createLocalApiTransport(bootstrap, {
        fetch: vi.fn(async () => status === 204
          ? new Response(null, { status })
          : jsonResponse({}, status)),
        origin: "http://127.0.0.1:1420",
      }));

      if (status === 204) {
        await expect(invoke(client)).resolves.toBeUndefined();
      } else {
        await expect(invoke(client)).rejects.toMatchObject({
          code: "response_contract_invalid",
        });
      }
    }
  });

  it("uses the exact Better Auth routes, methods, request IDs, and bodies", async () => {
    const account = {
      authenticated: true,
      access: "active",
      accountEpoch: 2,
      authoritySource: "live",
      accountId: "account-a",
      capabilities: [],
    };
    const fetch = vi.fn<FetchLike>(async (input) =>
      new URL(String(input)).pathname === "/v1/account/login-v2"
        ? jsonResponse(account)
        : new Response(null, { status: 204 }));
    const client = createAccountClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await expect(client.registerStart({
      name: "New User",
      email: "new@example.com",
      password: "register-secret",
    }, "register-start-1")).resolves.toBeUndefined();
    await expect(client.registerVerify({
      email: "new@example.com",
      otp: "123456",
    }, "register-verify-1")).resolves.toBeUndefined();
    await expect(client.passwordResetStart({
      email: "old@example.com",
    }, "password-reset-start-1")).resolves.toBeUndefined();
    await expect(client.passwordResetComplete({
      email: "old@example.com",
      otp: "654321",
      password: "replacement-secret",
    }, "password-reset-complete-1")).resolves.toBeUndefined();
    await expect(client.loginV2({
      email: "old@example.com",
      password: "replacement-secret",
    }, "login-v2-1")).resolves.toEqual(account);

    expect(fetch.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      method: init?.method,
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    }))).toEqual([
      {
        path: "/v1/account/register-start",
        method: "POST",
        requestId: "register-start-1",
        body: {
          name: "New User",
          email: "new@example.com",
          password: "register-secret",
        },
      },
      {
        path: "/v1/account/register-verify",
        method: "POST",
        requestId: "register-verify-1",
        body: { email: "new@example.com", otp: "123456" },
      },
      {
        path: "/v1/account/password-reset-start",
        method: "POST",
        requestId: "password-reset-start-1",
        body: { email: "old@example.com" },
      },
      {
        path: "/v1/account/password-reset-complete",
        method: "POST",
        requestId: "password-reset-complete-1",
        body: {
          email: "old@example.com",
          otp: "654321",
          password: "replacement-secret",
        },
      },
      {
        path: "/v1/account/login-v2",
        method: "POST",
        requestId: "login-v2-1",
        body: { email: "old@example.com", password: "replacement-secret" },
      },
    ]);
  });

  it("accepts terminal owner-preserving states and rejects authenticated switching", () => {
    for (const access of ["expired", "revoked"] as const) {
      expect(decodeAccountSnapshot({
        authenticated: false,
        access,
        accountEpoch: 5,
        authoritySource: "live",
        accountId: "account-a",
        capabilities: [],
      })).toMatchObject({ access, accountId: "account-a" });
    }
    expect(() => decodeAccountSnapshot({
      authenticated: true,
      access: "switching",
      accountEpoch: 6,
      authoritySource: "live",
      accountId: "account-b",
      capabilities: [],
    })).toThrow("invalid account snapshot");
  });

  it("separates snapshot reads from explicit account refresh mutations", async () => {
    const fetch = vi.fn<FetchLike>(async () => jsonResponse({
      authenticated: false,
      access: "signedOut",
      accountEpoch: 1,
      authoritySource: "live",
      capabilities: [],
    }));
    const client = createAccountClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await client.accountStatus();
    await client.refreshAccount("account-refresh-1");

    expect(fetch.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      method: init?.method ?? "GET",
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
    }))).toEqual([
      {
        path: "/v1/account/status",
        method: "GET",
        requestId: null,
      },
      {
        path: "/v1/account/refresh",
        method: "POST",
        requestId: "account-refresh-1",
      },
    ]);
  });

  it("decodes the additive legacy recovery result only when explicitly true", async () => {
    const recovered = decodeAccountSnapshot({
      authenticated: true,
      access: "active",
      accountEpoch: 2,
      authoritySource: "live",
      accountId: "account-a",
      capabilities: [],
      legacyHistoryRecovered: true,
    });

    expect(recovered.legacyHistoryRecovered).toBe(true);
    expect(() => decodeAccountSnapshot({
      ...recovered,
      legacyHistoryRecovered: false,
    })).toThrow("invalid account snapshot");
  });

  it("fails closed when production account responses omit authority metadata", async () => {
    const fetch = vi.fn<FetchLike>(async () => jsonResponse({
      authenticated: false,
      access: "signedOut",
      capabilities: [],
    }));
    const client = createAccountClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await expect(client.accountStatus()).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
    await expect(client.refreshAccount("refresh-invalid")).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
  });

  it("reads authoritative account usage from the stable endpoint", async () => {
    const fetch = vi.fn<FetchLike>(async () => jsonResponse({
      rateLimits: { status: "available", primary: null, secondary: null },
      tokenUsage: { status: "available", lifetimeTokens: 0 },
    }));
    const client = createAccountClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    const usage = await client.readAccountUsage();

    expect(usage.tokenUsage).toMatchObject({ lifetimeTokens: 0 });
    expect(usage.points).toEqual({ status: "unavailable" });
    expect(new URL(String(fetch.mock.calls[0][0])).pathname).toBe("/v1/account/usage");
  });

  it("decodes valid points and isolates malformed points from native usage", async () => {
    const fetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse({
        rateLimits: { status: "available", primary: null, secondary: null },
        tokenUsage: { status: "available", lifetimeTokens: 7 },
        points: {
          status: "available",
          remainingPoints: 6_820,
          grantedPoints: 10_000,
          resetsAt: 1_787_587_200_000,
        },
      }))
      .mockResolvedValueOnce(jsonResponse({
        rateLimits: { status: "available", primary: null, secondary: null },
        tokenUsage: { status: "available", lifetimeTokens: 8 },
        points: {
          status: "available",
          remainingPoints: -1,
          grantedPoints: 10_000,
          resetsAt: "private-invalid-reset",
        },
      }));
    const client = createAccountClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await expect(client.readAccountUsage()).resolves.toEqual({
      rateLimits: { status: "available", primary: null, secondary: null },
      tokenUsage: { status: "available", lifetimeTokens: 7 },
      points: {
        status: "available",
        remainingPoints: 6_820,
        grantedPoints: 10_000,
        resetsAt: 1_787_587_200_000,
      },
    });
    await expect(client.readAccountUsage()).resolves.toEqual({
      rateLimits: { status: "available", primary: null, secondary: null },
      tokenUsage: { status: "available", lifetimeTokens: 8 },
      points: { status: "unavailable" },
    });
  });

  it("uses exact Provider and Credential routes without persisting secret data", async () => {
    const fetch = vi.fn<FetchLike>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/providers") {
        return jsonResponse({
          defaultModel: "deepseek/deepseek-v4-pro",
          modelProviders: [],
          searchServices: [],
        });
      }
      if (path === "/v1/credentials") return jsonResponse({ data: [] });
      if (path.endsWith("/store") || path.endsWith("/revalidate")) {
        return jsonResponse({ status: "verified" });
      }
      return jsonResponse({ deleted: true });
    });
    const client = createAccountClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await client.listProviders();
    await client.listCredentials();
    await client.storeCredential("deepseek/v4", "credential-sentinel", "store-1");
    await client.revalidateCredential("deepseek/v4", "revalidate-1");
    await client.deleteCredential("deepseek/v4", "delete-1");

    expect(fetch.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      method: init?.method ?? "GET",
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }))).toEqual([
      { path: "/v1/providers", method: "GET", requestId: null, body: undefined },
      { path: "/v1/credentials", method: "GET", requestId: null, body: undefined },
      {
        path: "/v1/credentials/deepseek%2Fv4/store",
        method: "POST",
        requestId: "store-1",
        body: { value: "credential-sentinel" },
      },
      {
        path: "/v1/credentials/deepseek%2Fv4/revalidate",
        method: "POST",
        requestId: "revalidate-1",
        body: undefined,
      },
      {
        path: "/v1/credentials/deepseek%2Fv4",
        method: "DELETE",
        requestId: "delete-1",
        body: undefined,
      },
    ]);
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
