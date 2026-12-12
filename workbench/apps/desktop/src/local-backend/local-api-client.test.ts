// Boundary: Workbench Renderer Local API client contract tests; validates authenticated fail-closed decoding.
import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "./client/bootstrap";
import { COMPANY_MODULES } from "./selected-channel/followed-companies/contracts";
import {
  createLocalApiClient,
  type FetchLike,
  LocalApiError,
} from "./local-api-client";
import { createRequestId } from "./request-id";
import type { PptProStartRequest } from "./ppt-pro/contracts";

const token = "private-capability-token";
const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: token,
} satisfies TcpLocalBackendBootstrap;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("LocalApiClient", () => {
  describe("bootstrap identity contract", () => {
    it("accepts its Electron-owned service identity and additive fields", async () => {
      const client = createLocalApiClient(bootstrap, {
        fetch: vi.fn(async () => jsonResponse({
          ...bootstrapSnapshot(),
          futureCapability: true,
        })),
        origin: "http://127.0.0.1:1420",
      });

      await expect(client.bootstrap()).resolves.toEqual({
        apiVersion: "v1",
        serviceInstanceId: "service-1",
        state: "booting",
        privateProtocolVersion: 36,
      });
    });

    it("rejects a response from a different service instance", async () => {
      const client = createLocalApiClient(bootstrap, {
        fetch: vi.fn(async () => jsonResponse({
          ...bootstrapSnapshot(),
          serviceInstanceId: "stale-service",
        })),
        origin: "http://127.0.0.1:1420",
      });

      await expect(client.bootstrap()).rejects.toMatchObject({
        status: 502,
        code: "response_contract_invalid",
      });
    });
  });

  it("prewarms only public Skill references with one stable request ID", async () => {
    const fetch = vi.fn<FetchLike>(async () =>
      jsonResponse({ ready: [{ id: "skill-1", version: "1.2.3" }] }),
    );
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    });

    await client.prewarmCapabilities(
      [{ id: "skill-1", version: "1.2.3" }],
      "prewarm-1",
    );

    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:43123/v1/capabilities/prewarm");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("x-catalyst-request-id")).toBe(
      "prewarm-1",
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      releases: [{ id: "skill-1", version: "1.2.3" }],
    });
  });;;;

  it("reduces server and network failures without leaking secrets", async () => {
    const serverFetch = vi.fn(async () =>
      jsonResponse(
        {
          code: "account_required",
          message: "Sign in is required.",
          action: "Sign in and retry.",
        },
        401,
      ),
    );
    const serverClient = createLocalApiClient(bootstrap, {
      fetch: serverFetch,
      origin: "http://127.0.0.1:1420",
    });

    const serverError = await serverClient.accountStatus().catch((error) => error);
    expect(serverError).toBeInstanceOf(LocalApiError);
    expect(serverError).toMatchObject({
      status: 401,
      code: "account_required",
      action: "Sign in and retry.",
    });
    expect(String(serverError)).not.toContain(token);

    const networkClient = createLocalApiClient(bootstrap, {
      fetch: vi.fn(async () => {
        throw new Error(`transport ${token} private prompt`);
      }),
      origin: "http://127.0.0.1:1420",
    });
    const networkError = await networkClient
      .login({ email: "user@example.com", password: "secret-password" }, "login-1")
      .catch((error) => error);
    expect(networkError).toMatchObject({ code: "network_unavailable", status: 0 });
    expect(String(networkError)).not.toContain(token);
    expect(String(networkError)).not.toContain("private prompt");
    expect(String(networkError)).not.toContain("secret-password");
  });

  it("reports stdio PDF byte read failures once without exposing sink errors", async () => {
    const onFailure = vi.fn(() => { throw new Error("sink failed"); });
    const client = createLocalApiClient(
      {
        apiVersion: "v1",
        address: "stdio.invalid:0",
        serviceInstanceId: "service-stdio",
        transport: "stdio",
      },
      {
        fetch: vi.fn(async () => ({
          ok: true,
          status: 206,
          headers: new Headers({
            "content-length": "4",
            "content-range": "bytes 0-3/4",
            "content-type": "application/pdf",
          }),
          arrayBuffer: async () => { throw new Error("private PDF contents"); },
        }) as unknown as Response),
        origin: "http://127.0.0.1:1420",
        onFailure,
      },
    );
    const reportId = `rh_${"a".repeat(64)}`;
    const source = client.researchRepository.brokerReports.contentSource(reportId, "open-1");
    if (!source.loadRange) throw new Error("expected stdio loader");

    await expect(source.loadRange(0, 4, new AbortController().signal)).rejects
      .toMatchObject({ code: "response_contract_invalid" });
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it("keeps every account, thread, and interaction route on the v1 boundary", async () => {
    const account = {
      authenticated: false,
      access: "signedOut",
      accountEpoch: 1,
      authoritySource: "live",
      capabilities: [],
    };
    const fetch = vi.fn<FetchLike>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/snapshot") {
        return jsonResponse({
          revision: 1,
          state: "signedOut",
          account,
          runtime: { status: "ready", privateProtocolVersion: 36 },
        });
      }
      if (path.startsWith("/v1/account/")) return jsonResponse(account);
      if (path === "/v1/bootstrap") return jsonResponse(bootstrapSnapshot());
      if (path === "/v1/threads/thread%2F1") {
        return jsonResponse({
          id: "thread/1",
          name: null,
          preview: "",
          ephemeral: false,
          modelProvider: "catalyst",
          cwd: "",
          turns: [],
        });
      }
      return jsonResponse({});
    });
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    });

    await client.bootstrap();
    await client.snapshot();
    await client.accountStatus();
    await client.refreshAccount("account-refresh");
    await client.login({ email: "user@example.com", password: "secret" }, "login");
    await client.register(
      {
        name: "User",
        email: "user@example.com",
        password: "secret",
        inviteCode: "invite",
      },
      "register",
    );
    await client.redeem({ inviteCode: "invite" }, "redeem");
    await client.logout("logout");
    await client.listCapabilities();
    await client.listLaunchers();
    await client.listArtifacts();
    await client.readArtifactContent("artifact/1");
    await client.startThread({
      ephemeral: false,
      initialPlacement: { type: "temporary" },
    }, "thread-start");
    await client.readThread("thread/1");
    await client.resumeThread("thread/1", "thread-resume");
    await client.compactThread("thread/1", "thread-compact");
    await client.deleteThread("thread/1", "thread-delete");
    await client.interruptTurn("thread/1", "turn/1", "turn-interrupt");
    await client.listInteractions();
    await client.respondToInteraction(
      "interaction/1",
      { type: "approval", decision: "decline" },
      "interaction-response",
    );

    expect(
      fetch.mock.calls.map(([url, init]) => {
        const headers = new Headers(init?.headers);
        return [
          init?.method ?? "GET",
          new URL(String(url)).pathname,
          headers.get("x-catalyst-request-id"),
        ];
      }),
    ).toEqual([
      ["GET", "/v1/bootstrap", null],
      ["GET", "/v1/snapshot", null],
      ["GET", "/v1/account/status", null],
      ["POST", "/v1/account/refresh", "account-refresh"],
      ["POST", "/v1/account/login", "login"],
      ["POST", "/v1/account/register", "register"],
      ["POST", "/v1/account/redeem", "redeem"],
      ["POST", "/v1/account/logout", "logout"],
      ["GET", "/v1/capabilities", null],
      ["GET", "/v1/launchers", null],
      ["GET", "/v1/artifacts", null],
      ["GET", "/v1/artifacts/artifact%2F1/content", null],
      ["POST", "/v1/threads", "thread-start"],
      ["GET", "/v1/threads/thread%2F1", null],
      ["POST", "/v1/threads/thread%2F1/resume", "thread-resume"],
      ["POST", "/v1/threads/thread%2F1/compact", "thread-compact"],
      ["DELETE", "/v1/threads/thread%2F1", "thread-delete"],
      [
        "POST",
        "/v1/threads/thread%2F1/turns/turn%2F1/interrupt",
        "turn-interrupt",
      ],
      ["GET", "/v1/interactions", null],
      [
        "POST",
        "/v1/interactions/interaction%2F1/respond",
        "interaction-response",
      ],
    ]);
  });

  it("exposes product clients only through product and tab namespaces", async () => {
    const client = createLocalApiClient(bootstrap, {
      fetch: vi.fn(async () => jsonResponse({ categories: [], sources: [] })),
      origin: "http://tauri.localhost",
    });

    await expect(client.selectedChannel.rss.readRssCatalog()).resolves.toEqual({
      categories: [],
      sources: [],
    });
    expect(Object.keys(client.selectedChannel).sort()).toEqual([
      "followedCompanies",
      "home",
      "rss",
      "wechat",
    ]);
    expect(Object.keys(client.researchRepository)).toEqual(["brokerReports"]);
    expect(client).not.toHaveProperty("readWechatCatalog");
    expect(client).not.toHaveProperty("listRssArticles");
    expect(client).not.toHaveProperty("listFollowedCompanies");
    expect(client).not.toHaveProperty("brokerReports");
  });

  it("uses strict selected channel contracts and authenticated avatar reads", async () => {
    const catalog = {
      categories: [{
        categoryId: "wechat-uncategorized", serverCategoryId: null, serverName: null,
        displayName: "未分类", origin: "system", localSortOrder: 0, hidden: false,
      }],
      accounts: [{
        accountId: "account-1", fakeid: "fakeid-1", nickname: "公众号", alias: "account",
        avatarAvailable: true, discoveryUrl: "https://server.example/api/rss/fakeid-1",
        serverCategoryId: null, categoryId: "wechat-uncategorized",
        categoryAssignment: "server", subscribed: true, serverPresent: true,
        syncState: "waitingFirstSync",
        lastUpdateAttemptAtMs: null, lastUpdateSuccessAtMs: null, lastUpdateError: null,
      }],
    };
    const article = {
      articleId: "article-1", accountId: "account-1",
      originalUrl: "https://mp.weixin.qq.com/s/article-1", title: "文章",
      summary: "文章的一句话摘要",
      publishedAtMs: 1, discoveredAtMs: 1, parseStatus: "ready",
      parseError: null, downloadState: "downloaded",
    };
    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/avatar")) {
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "image/png" },
        });
      }
      if (url.pathname.endsWith("/articles")) {
        return jsonResponse({ data: [article], nextOffset: null });
      }
      return jsonResponse(catalog);
    });
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://tauri.localhost",
    });

    await expect(client.selectedChannel.wechat.readWechatCatalog()).resolves.toEqual(catalog);
    expect(JSON.stringify(await client.selectedChannel.wechat.readWechatCatalog())).not.toContain("avatarUrl");
    await expect(client.selectedChannel.wechat.listWechatArticles({
      categoryId: "wechat-uncategorized",
      downloadState: "downloaded",
      sort: "discoveredNewest",
      offset: 0,
      limit: 20,
    })).resolves.toEqual({ data: [article], nextOffset: null });
    await expect(client.selectedChannel.wechat.setAllWechatSubscriptions(
      { subscribed: true, clearHistory: false },
      "bulk-membership-1",
    )).resolves.toEqual(catalog);
    const accountAvatar = await client.selectedChannel.wechat.readWechatAccountAvatar("account-1");
    const searchAvatar = await client.selectedChannel.wechat.readWechatSearchAvatar("fakeid/1==");
    expect(accountAvatar.type).toBe("image/png");
    expect(searchAvatar.type).toBe("image/png");
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual(expect.arrayContaining([
      expect.stringContaining("/accounts/account-1/avatar"),
      expect.stringContaining("/search-candidates/avatar?fakeid=fakeid%2F1%3D%3D"),
      expect.stringContaining("/accounts/subscription"),
      expect.stringContaining("sort=discoveredNewest"),
    ]));
    for (const [, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(headers.get("origin")).toBe("http://tauri.localhost");
    }
  });

  it("passes article cancellation through without rewriting it as a network error", async () => {
    const fetch = vi.fn<FetchLike>((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    }));
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://tauri.localhost",
    });
    const abort = new AbortController();

    const promise = client.selectedChannel.wechat.listWechatArticles({}, abort.signal);
    abort.abort();

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch.mock.calls[0]?.[1]?.signal).toBe(abort.signal);
  });

  it("passes followed-company cancellation to fetch and strictly rejects expanded resources", async () => {
    const abort = new AbortController();
    const cancelledFetch = vi.fn<FetchLike>((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    }));
    const cancelled = createLocalApiClient(bootstrap, {
      fetch: cancelledFetch,
      origin: "http://tauri.localhost",
    });
    const pending = cancelled.selectedChannel.followedCompanies.listFollowedCompanies({ followed: true }, abort.signal);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelledFetch.mock.calls[0]?.[1]?.signal).toBe(abort.signal);

    const expanded = createLocalApiClient(bootstrap, {
      fetch: vi.fn(async () => jsonResponse({
        data: [{
          unifiedSocialCreditCode: "91310000677833266F",
          name: "示例企业",
          status: "存续",
          followed: true,
          followedAtMs: 1,
          unfollowedAtMs: null,
          updatedAtMs: 2,
          keyNo: "DO_NOT_RENDER",
        }],
        nextOffset: null,
        total: 1,
      })),
      origin: "http://tauri.localhost",
    });
    await expect(expanded.selectedChannel.followedCompanies.listFollowedCompanies()).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
  });

  it("uses the exact followed-company method, route, payload, request ID, and abort matrix", async () => {
    const creditCode = "91310000677833266F";
    const company = {
      unifiedSocialCreditCode: creditCode,
      name: "示例企业",
      status: "存续",
      followed: true,
      followedAtMs: 1,
      unfollowedAtMs: null,
      updatedAtMs: 2,
    };
    const page = { data: [company], nextOffset: null, total: 1 };
    const updateStatus = {
      status: "running",
      runId: "run-1",
      totalCompanies: 1,
      completedCompanies: 0,
      currentCompanyName: null,
      currentModule: null,
      stopRequested: false,
      errorCode: null,
      startedAtMs: 1,
      finishedAtMs: null,
    };
    const responses = {
      overview: {
        followedCompanyCount: 1,
        latestRunEventCount: 1,
        attentionEventCount: 0,
        needsAttentionCompanyCount: 0,
        lastUpdateAtMs: 2,
      },
      detail: {
        company,
        latestUpdateState: null,
        latestUpdateErrorCode: null,
        modules: COMPANY_MODULES.map((module) => ({
          module,
          resultKind: "empty",
          lastSuccessAtMs: 2,
          latestRunState: "succeeded",
          latestRunResultKind: "empty",
          latestRunFinishedAtMs: 2,
          latestRunErrorCode: null,
          directRows: [],
        })),
      },
      rows: { data: [], nextOffset: null, total: 0 },
      events: { data: [], nextOffset: null, total: 0 },
      login: { status: "loggedIn" },
      search: { searchSessionId: "search-1", groups: [] },
    };
    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      const path = url.pathname;
      if (path.endsWith("/overview")) return jsonResponse(responses.overview);
      if (path.endsWith("/module-rows")) return jsonResponse(responses.rows);
      if (path.endsWith("/events")) return jsonResponse(responses.events);
      if (path.includes("/qcc/")) return jsonResponse(responses.login);
      if (path.endsWith("/search")) return jsonResponse(responses.search);
      if (path.includes("/updates")) return jsonResponse(updateStatus);
      if (path.endsWith("/follow") && path.includes("/companies/")) {
        return jsonResponse(company);
      }
      if (path.endsWith("/follow") || path.endsWith("/companies")) return jsonResponse(page);
      return jsonResponse(responses.detail);
    });
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://tauri.localhost",
    });
    const abort = new AbortController();
    const signal = abort.signal;
    const selection = {
      searchSessionId: "search-1",
      selections: [{ queryId: "query-1", candidateId: "candidate-1" }],
    };

    await client.selectedChannel.followedCompanies.readFollowedCompaniesOverview(signal);
    await client.selectedChannel.followedCompanies.listFollowedCompanies({ followed: false, offset: 5, limit: 10 }, signal);
    await client.selectedChannel.followedCompanies.readFollowedCompany(creditCode, signal);
    await client.selectedChannel.followedCompanies.listFollowedCompanyModuleRows(creditCode, "shareholders", 7, 20, signal);
    await client.selectedChannel.followedCompanies.listFollowedCompanyEvents({
      creditCode, module: "branches", offset: 3, limit: 15,
    }, signal);
    await client.selectedChannel.followedCompanies.readQccLoginStatus(signal);
    await client.selectedChannel.followedCompanies.prepareQccLogin("prepare-1");
    await client.selectedChannel.followedCompanies.finishQccLogin("finish-1");
    await client.selectedChannel.followedCompanies.searchFollowedCompanies(["示例", "测试"], "search-1");
    await client.selectedChannel.followedCompanies.followCompanies(selection, "follow-1");
    await client.selectedChannel.followedCompanies.unfollowCompany(creditCode, "unfollow-1");
    await client.selectedChannel.followedCompanies.readFollowedCompaniesUpdateStatus(signal);
    await client.selectedChannel.followedCompanies.startFollowedCompaniesUpdate("update-start-1");
    await client.selectedChannel.followedCompanies.stopFollowedCompaniesUpdate("update-stop-1");

    expect(fetch.mock.calls.map(([input, init]) => {
      const url = new URL(String(input));
      return [
        init?.method ?? "GET",
        `${url.pathname}${url.search}`,
        init?.body ?? null,
        new Headers(init?.headers).get("x-catalyst-request-id"),
        init?.signal === signal,
      ];
    })).toEqual([
      ["GET", "/v1/selected-channel/followed-companies/overview", null, null, true],
      ["GET", "/v1/selected-channel/followed-companies/companies?followed=false&offset=5&limit=10", null, null, true],
      ["GET", `/v1/selected-channel/followed-companies/companies/${creditCode}`, null, null, true],
      ["GET", `/v1/selected-channel/followed-companies/companies/${creditCode}/module-rows?module=shareholders&offset=7&limit=20`, null, null, true],
      ["GET", `/v1/selected-channel/followed-companies/events?creditCode=${creditCode}&module=branches&offset=3&limit=15`, null, null, true],
      ["GET", "/v1/selected-channel/followed-companies/qcc/login-status", null, null, true],
      ["POST", "/v1/selected-channel/followed-companies/qcc/prepare-login", null, "prepare-1", false],
      ["POST", "/v1/selected-channel/followed-companies/qcc/finish-login", null, "finish-1", false],
      ["POST", "/v1/selected-channel/followed-companies/search", JSON.stringify({ lines: ["示例", "测试"] }), "search-1", false],
      ["POST", "/v1/selected-channel/followed-companies/follow", JSON.stringify(selection), "follow-1", false],
      ["DELETE", `/v1/selected-channel/followed-companies/companies/${creditCode}/follow`, null, "unfollow-1", false],
      ["GET", "/v1/selected-channel/followed-companies/updates/current", null, null, true],
      ["POST", "/v1/selected-channel/followed-companies/updates", null, "update-start-1", false],
      ["POST", "/v1/selected-channel/followed-companies/updates/current/stop", null, "update-stop-1", false],
    ]);
  });

  it("strictly decodes the read-only selected channel automatic status", async () => {
    const running = {
      status: "running", phase: "feeds", completed: 3, total: 10,
      summary: null, errorCode: null,
    };
    const fetch = vi.fn<FetchLike>(async () => jsonResponse(running));
    const client = createLocalApiClient(bootstrap, { fetch, origin: "http://tauri.localhost" });

    await expect(client.selectedChannel.wechat.readWechatArticleRefreshStatus()).resolves.toEqual(running);
    expect(fetch.mock.calls.map(([input, init]) => [
      new URL(String(input)).pathname,
      init?.method ?? "GET",
    ])).toEqual([
      ["/v1/selected-channel/wechat/articles/refresh/status", "GET"],
    ]);
  });

  it("accepts a completed catalog-only refresh without an article phase", async () => {
    const completed = {
      status: "completed", phase: null, completed: 0, total: 0,
      summary: {
        accountTotal: 0, accountSucceeded: 0, accountFailed: 0,
        articleDiscovered: 0, results: [],
      },
      errorCode: null,
    };
    const fetch = vi.fn<FetchLike>(async () => jsonResponse(completed));
    const client = createLocalApiClient(bootstrap, { fetch, origin: "http://tauri.localhost" });

    await expect(client.selectedChannel.wechat.readWechatArticleRefreshStatus()).resolves.toEqual(completed);
  });

  it("strictly accepts source, sync, partial, and offline states", async () => {
    const sourceStates = {
      data: [
        { fakeid: "preset", nickname: "预制", alias: "", avatarAvailable: false, sourceState: "preset" },
        { fakeid: "shared", nickname: "共享", alias: "", avatarAvailable: false, sourceState: "userAdded" },
        { fakeid: "new", nickname: "新增", alias: "", avatarAvailable: false, sourceState: "new" },
      ],
    };
    const searchClient = createLocalApiClient(bootstrap, {
      fetch: vi.fn(async () => jsonResponse(sourceStates)),
      origin: "http://tauri.localhost",
    });
    await expect(searchClient.selectedChannel.wechat.searchWechatAccounts("公众号")).resolves.toEqual(sourceStates);

    for (const status of ["partial", "offline"] as const) {
      const value = {
        status, phase: "feeds", completed: 1, total: 1,
        summary: {
          accountTotal: 1, accountSucceeded: 0, accountFailed: 1,
          articleDiscovered: 0, results: [{
            accountId: "account", succeeded: false, articleDiscovered: 0,
            errorCode: "feed_host_unavailable",
          }],
        },
        errorCode: null,
      };
      const client = createLocalApiClient(bootstrap, {
        fetch: vi.fn(async () => jsonResponse(value)),
        origin: "http://tauri.localhost",
      });
      await expect(client.selectedChannel.wechat.readWechatArticleRefreshStatus()).resolves.toEqual({
        ...value,
        summary: {
          ...value.summary,
          results: [{
            ...value.summary.results[0],
            failure: {
              code: "feed_host_unavailable",
              message: "The WeChat article refresh failed.",
              action: "Review the error code and retry the refresh.",
              retryable: null,
              status: null,
              diagnostic: null,
              occurredAtMs: null,
            },
          }],
        },
      });
    }
  });

  it("rejects an invalid selected channel sort before fetch", async () => {
    const fetch = vi.fn<FetchLike>(async () => jsonResponse({ data: [], nextOffset: null }));
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://tauri.localhost",
    });

    let error: unknown;
    try {
      client.selectedChannel.wechat.listWechatArticles({ sort: "invalid" as never });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(LocalApiError);
    expect(error).toMatchObject({ code: "response_contract_invalid" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects expanded selected channel fields, enums, and oversized pages", async () => {
    const validCategory = {
      categoryId: "wechat-uncategorized", serverCategoryId: null, serverName: null,
      displayName: "未分类", origin: "system", localSortOrder: 0, hidden: false,
    };
    const cases: Array<[unknown, (client: ReturnType<typeof createLocalApiClient>) => Promise<unknown>]> = [
      [
        { categories: [{ ...validCategory, secret: "DO_NOT_RENDER" }], accounts: [] },
        (client) => client.selectedChannel.wechat.readWechatCatalog(),
      ],
      [
        { categories: [{ ...validCategory, origin: "remote" }], accounts: [] },
        (client) => client.selectedChannel.wechat.readWechatCatalog(),
      ],
      [
        { data: Array.from({ length: 201 }, () => ({
          articleId: "a", accountId: "b", originalUrl: "https://mp.weixin.qq.com/s/a",
          title: null, publishedAtMs: null, discoveredAtMs: 1, parseStatus: "pending",
          parseError: null, downloadState: "notDownloaded",
        })), nextOffset: null },
        (client) => client.selectedChannel.wechat.listWechatArticles({ limit: 200 }),
      ],
    ];
    for (const [body, invoke] of cases) {
      const client = createLocalApiClient(bootstrap, {
        fetch: vi.fn(async () => jsonResponse(body)),
        origin: "http://tauri.localhost",
      });
      const error = await invoke(client).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LocalApiError);
      expect(error).toMatchObject({ code: "response_contract_invalid" });
      expect(String(error)).not.toContain("DO_NOT_RENDER");
    }
  });
});

function bootstrapSnapshot() {
  return {
    apiVersion: "v1",
    serviceInstanceId: "service-1",
    state: "starting",
    privateProtocolVersion: 36,
  };
}

describe("PPT Pro LocalApiClient", () => {
  it("uses only dedicated routes, exact request IDs, and bounded request bodies", async () => {
    const template = {
      id: "builtin-white-light-v1",
      kind: "builtin",
      displayName: "机构灰白",
      sourceSha256: "a".repeat(64),
      sizeBytes: 1024,
      createdAt: null,
      status: "ready",
      compilerVersion: "1",
      availableRoles: ["cover", "body"],
      compiledAt: null,
    };
    const fetch = vi.fn<FetchLike>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/capability")) {
        return jsonResponse({ available: true, reason: null });
      }
      if (url.pathname.endsWith("/thread-ppt")) return new Response(null, { status: 204 });
      if (url.pathname.endsWith("/conversations")) {
        return jsonResponse({ threadId: "thread-ppt", turnId: "turn-ppt" }, 201);
      }
      if (init?.method === "POST") return jsonResponse(template, 201);
      return jsonResponse([template]);
    });
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://tauri.localhost",
    });
    const request = {
      mode: "create",
      scenario: "investmentCommittee",
      focuses: ["competitiveLandscape"],
      pages: { type: "adaptive" },
      template: { type: "template", templateId: "personal-1" },
      referenceFileIds: [],
      otherRequirements: "突出结论",
      model: "attacker-model",
      skills: [{ id: "other", version: "1" }],
      prompt: "attacker prompt",
    } as PptProStartRequest;

    await expect(client.readPptProCapability()).resolves.toEqual({ available: true });
    await client.listPptProTemplates();
    await client.importPptProTemplate(
      { fileId: `file-${"a".repeat(64)}`, displayName: "我的模板" },
      "ppt-template-import-1",
    );
    await client.removePptProTemplate("thread-ppt", "ppt-template-remove-1");
    await client.renamePptProTemplate(
      "personal-1",
      { displayName: "投行蓝模板" },
      "ppt-template-rename-1",
    );
    await client.recompilePptProTemplate("personal-1", "ppt-template-recompile-1");
    await client.startPptProConversation({
      intake: request,
    }, "ppt-conversation-start-1");

    expect(fetch.mock.calls.map(([input, init]) => ({
      path: new URL(String(input)).pathname,
      method: init?.method ?? "GET",
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
    }))).toEqual([
      { path: "/v1/ppt-pro/capability", method: "GET", requestId: null },
      { path: "/v1/ppt-pro/templates", method: "GET", requestId: null },
      {
        path: "/v1/ppt-pro/templates",
        method: "POST",
        requestId: "ppt-template-import-1",
      },
      {
        path: "/v1/ppt-pro/templates/thread-ppt",
        method: "DELETE",
        requestId: "ppt-template-remove-1",
      },
      {
        path: "/v1/ppt-pro/templates/personal-1/rename",
        method: "POST",
        requestId: "ppt-template-rename-1",
      },
      {
        path: "/v1/ppt-pro/templates/personal-1/recompile",
        method: "POST",
        requestId: "ppt-template-recompile-1",
      },
      {
        path: "/v1/ppt-pro/conversations",
        method: "POST",
        requestId: "ppt-conversation-start-1",
      },
    ]);
    expect(JSON.parse(String(fetch.mock.calls[4][1]?.body))).toEqual({
      displayName: "投行蓝模板",
    });
    const body = JSON.parse(String(fetch.mock.calls[6][1]?.body));
    expect(body).toEqual({
      intake: {
        mode: "create",
        scenario: "investmentCommittee",
        focuses: ["competitiveLandscape"],
        pages: { type: "adaptive" },
        template: { type: "template", templateId: "personal-1" },
        referenceFileIds: [],
        otherRequirements: "突出结论",
      },
    });
    expect(body).not.toHaveProperty("reasoningEffort");
    expect(body).not.toHaveProperty("model");
    expect(body).not.toHaveProperty("skills");
    expect(body).not.toHaveProperty("prompt");
  });
});

describe("createRequestId", () => {
  it("creates distinct opaque request IDs", () => {
    const first = createRequestId("turn");
    const second = createRequestId("turn");

    expect(first).toMatch(/^turn-[a-zA-Z0-9-]+$/);
    expect(second).not.toBe(first);
  });
});
