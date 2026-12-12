import { describe, expect, it, vi } from "vitest";

import type { AccountSnapshot } from "../../../local-backend/contracts";
import type {
  CompanyDetailResource,
  CompanyEventPageResource,
  CompanyModule,
  CompanyPageResource,
  CompanyResource,
  FollowedCompaniesClient,
  ModuleRowPageResource,
} from "../../../local-backend/selected-channel/followed-companies/client";
import { LocalApiError } from "../../../local-backend/local-api-client";
import { FollowedCompaniesController } from "./controller";
import { createWorkbenchStore } from "../../workbench-store";

const active: AccountSnapshot = {
  authenticated: true,
  access: "active",
  user: { id: "user-1", email: "u@example.com", name: "User", role: "user" },
  capabilities: [],
};

function company(name: string, code = "91310000677833266F"): CompanyResource {
  return {
    unifiedSocialCreditCode: code,
    name,
    status: "存续",
    followed: true,
    followedAtMs: 1,
    unfollowedAtMs: null,
    updatedAtMs: 2,
  };
}

function page(name: string, nextOffset: number | null = null): CompanyPageResource {
  return { data: [company(name)], nextOffset, total: 1 };
}

function detail(name: string, code = "91310000677833266F"): CompanyDetailResource {
  return {
    company: company(name, code),
    latestUpdateState: null,
    latestUpdateErrorCode: null,
    modules: [],
  };
}

function eventPage(
  id: string,
  nextOffset: number | null = null,
  total = 1,
): CompanyEventPageResource {
  return {
    data: [{
      eventId: id,
      runId: "run-1",
      unifiedSocialCreditCode: "91310000677833266F",
      module: "shareholders",
      severity: "attention",
      changeKind: "changed",
      rowId: "row-1",
      fieldKey: "ratio",
      fieldLabel: "持股比例",
      before: "10%",
      after: "20%",
      discoveredAtMs: 1,
    }],
    nextOffset,
    total,
  };
}

function rowPage(
  id: string,
  nextOffset: number | null = null,
  total = 1,
): ModuleRowPageResource {
  return {
    data: [{ rowId: id, fields: [{ key: "name", label: "名称", value: id }] }],
    nextOffset,
    total,
  };
}

function activeStore() {
  const store = createWorkbenchStore();
  store.setState({ account: active, rootState: "ready", serviceInstanceId: "service-1" });
  return store;
}

function client(overrides: Partial<FollowedCompaniesClient> = {}): FollowedCompaniesClient {
  return {
    readFollowedCompaniesOverview: vi.fn(async () => ({
      followedCompanyCount: 0,
      latestRunEventCount: 0,
      attentionEventCount: 0,
      needsAttentionCompanyCount: 0,
      lastUpdateAtMs: null,
    })),
    listFollowedCompanies: vi.fn(async () => ({ data: [], nextOffset: null, total: 0 })),
    listFollowedCompanyEvents: vi.fn(async () => ({ data: [], nextOffset: null, total: 0 })),
    readFollowedCompaniesUpdateStatus: vi.fn(async () => ({
      status: "idle", runId: null, totalCompanies: 0, completedCompanies: 0,
      currentCompanyName: null, currentModule: null, stopRequested: false,
      errorCode: null, startedAtMs: null, finishedAtMs: null,
    })),
    readQccLoginStatus: vi.fn(async () => ({ status: "loggedOut" })),
    ...overrides,
  } as FollowedCompaniesClient;
}

describe("FollowedCompaniesController", () => {
  it("retains full detail, metrics, event, login, and mutation failures independently", async () => {
    const store = activeStore();
    const failures = {
      detail: diagnosticFailure("company_detail_unavailable"),
      overview: diagnosticFailure("company_metrics_unavailable"),
      events: diagnosticFailure("company_events_unavailable"),
      login: diagnosticFailure("qcc_login_status_unavailable"),
      search: diagnosticFailure("company_search_unavailable"),
    };
    const controller = new FollowedCompaniesController(client({
      readFollowedCompany: vi.fn().mockRejectedValue(failures.detail),
      readFollowedCompaniesOverview: vi.fn().mockRejectedValue(failures.overview),
      listFollowedCompanyEvents: vi.fn().mockRejectedValue(failures.events),
      readQccLoginStatus: vi.fn().mockRejectedValue(failures.login),
      searchFollowedCompanies: vi.fn().mockRejectedValue(failures.search),
    }), store);

    await Promise.all([
      expect(controller.loadCompany("91310000677833266F")).rejects.toBe(failures.detail),
      expect(controller.loadOverview()).rejects.toBe(failures.overview),
      expect(controller.loadEvents()).rejects.toBe(failures.events),
      expect(controller.checkLogin()).rejects.toBe(failures.login),
      expect(controller.search(["示例"])).rejects.toBe(failures.search),
    ]);

    const state = store.getState().selectedChannel.followedCompanies;
    expect(state.reads.detail.failure?.diagnostic?.rawCode).toBe("raw_company_detail_unavailable");
    expect(state.reads.overview.failure?.code).toBe("company_metrics_unavailable");
    expect(state.reads.events.failure?.code).toBe("company_events_unavailable");
    expect(state.reads.login.failure?.code).toBe("qcc_login_status_unavailable");
    expect(state.mutations.search.failure?.code).toBe("company_search_unavailable");
  });

  it("presents followed_companies_unavailable without losing cached data or diagnostics", async () => {
    const unavailable = diagnosticFailure("followed_companies_unavailable");
    const readOverview = vi.fn()
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce({
        followedCompanyCount: 1,
        latestRunEventCount: 0,
        attentionEventCount: 0,
        needsAttentionCompanyCount: 0,
        lastUpdateAtMs: null,
      });
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        followedCompanies: {
          ...state.selectedChannel.followedCompanies,
          companies: [company("已缓存企业")],
        },
      },
    }));
    const controller = new FollowedCompaniesController(client({
      readFollowedCompaniesOverview: readOverview,
    }), store);

    await expect(controller.loadOverview()).rejects.toBe(unavailable);

    expect(store.getState().selectedChannel.followedCompanies).toMatchObject({
      companies: [company("已缓存企业")],
      reads: {
        overview: {
          status: "error",
          failure: {
            status: 503,
            code: "followed_companies_unavailable",
            message: "关注企业功能暂时不可用。",
            action: "请重启 Cata 后重试。",
            retryable: true,
            diagnostic: {
              source: "local-core",
              rawCode: "raw_followed_companies_unavailable",
              rawMessage: "followed_companies_unavailable raw detail",
              rawAction: null,
            },
          },
        },
      },
    });

    await controller.loadOverview();
    expect(store.getState().selectedChannel.followedCompanies.reads.overview)
      .toEqual({ status: "ready", failure: null });
  });

  it("aborts stale list queries, preserves visible rows, and commits only the newest query", async () => {
    const first = deferred<CompanyPageResource>();
    const second = deferred<CompanyPageResource>();
    let firstSignal: AbortSignal | undefined;
    const listFollowedCompanies = vi.fn((_query, signal?: AbortSignal) => {
      if (listFollowedCompanies.mock.calls.length === 1) {
        firstSignal = signal;
        signal?.addEventListener("abort", () => {
          first.reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
        return first.promise;
      }
      return second.promise;
    });
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        followedCompanies: {
          ...state.selectedChannel.followedCompanies,
          companies: [company("visible")],
          reads: {
            ...state.selectedChannel.followedCompanies.reads,
            companies: { status: "ready", failure: null },
          },
        },
      },
    }));
    const controller = new FollowedCompaniesController(
      client({ listFollowedCompanies }), store,
    );

    const stale = controller.loadCompanies({ followed: false });
    void stale.catch(() => undefined);
    const latest = controller.loadCompanies({ followed: true });

    expect(firstSignal?.aborted).toBe(true);
    expect(store.getState().selectedChannel.followedCompanies.companies[0]?.name)
      .toBe("visible");
    second.resolve(page("current"));
    await latest;
    await expect(stale).rejects.toMatchObject({ name: "AbortError" });
    expect(store.getState().selectedChannel.followedCompanies.companies[0]?.name)
      .toBe("current");
    expect(store.getState().selectedChannel.followedCompanies.reads.companies.failure).toBeNull();
  });

  it("drops reads after account identity or service instance changes", async () => {
    const pending = deferred<CompanyPageResource>();
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({
      listFollowedCompanies: vi.fn(() => pending.promise),
    }), store);

    const load = controller.loadCompanies({ followed: true });
    store.setState({
      account: { authenticated: false, access: "signedOut", capabilities: [] },
      serviceInstanceId: "service-2",
    });
    pending.resolve(page("stale"));
    await load;

    expect(store.getState().selectedChannel.followedCompanies.companies).toEqual([]);
  });

  it("appends each query page once and deduplicates by unified credit code", async () => {
    const duplicate = company("updated");
    const next = company("second", "91310000677833266G");
    const listFollowedCompanies = vi.fn()
      .mockResolvedValueOnce({ data: [company("first")], nextOffset: 1, total: 2 })
      .mockResolvedValueOnce({ data: [duplicate, next], nextOffset: null, total: 2 });
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({ listFollowedCompanies }), store);

    await controller.loadCompanies({ followed: true });
    await controller.loadCompanies({ followed: true }, true);
    await controller.loadCompanies({ followed: true }, true);

    expect(listFollowedCompanies).toHaveBeenCalledTimes(2);
    expect(store.getState().selectedChannel.followedCompanies.companies)
      .toEqual([duplicate, next]);
  });

  it("strictly caps company and event reads independently at five pages", async () => {
    const listFollowedCompanies = vi.fn(async ({ offset = 0 }: { offset?: number }) => ({
      data: [company(`company-${offset}`, `code-${offset}`)],
      nextOffset: offset + 50,
      total: 1_000,
    }));
    const listFollowedCompanyEvents = vi.fn(async ({ offset = 0 }: { offset?: number }) => ({
      ...eventPage(`event-${offset}`, offset + 50, 1_000),
      data: [
        eventPage(`event-${offset}-a`).data[0]!,
        { ...eventPage(`event-${offset}-b`).data[0]!, eventId: `event-${offset}-b` },
      ],
    }));
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({
      listFollowedCompanies,
      listFollowedCompanyEvents,
    }), store);

    await controller.loadCompanies();
    await controller.loadEvents();
    for (let pageIndex = 1; pageIndex < 5; pageIndex += 1) {
      await controller.loadCompanies({}, true);
      await controller.loadEvents({}, true);
    }
    await controller.loadCompanies({}, true);
    await controller.loadEvents({}, true);

    const state = store.getState().selectedChannel.followedCompanies;
    expect(listFollowedCompanies).toHaveBeenCalledTimes(5);
    expect(listFollowedCompanyEvents).toHaveBeenCalledTimes(5);
    expect(state.companyNextOffset).toBeNull();
    expect(state.eventNextOffset).toBeNull();
    expect(state.companiesCapped).toBe(true);
    expect(state.eventsCapped).toBe(true);
    expect(state.companies).toHaveLength(5);
    expect(state.events).toHaveLength(10);

    await controller.loadCompanies();
    await controller.loadEvents();
    expect(listFollowedCompanies).toHaveBeenCalledTimes(6);
    expect(listFollowedCompanyEvents).toHaveBeenCalledTimes(6);
  });

  it("keeps mutation lanes independent and prevents stale lane results from committing", async () => {
    const search = deferred<never>();
    const update = deferred<ReturnType<typeof updateStatus>>();
    const startFollowedCompaniesUpdate = vi.fn(() => update.promise);
    const searchFollowedCompanies = vi.fn(() => search.promise);
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({
      searchFollowedCompanies,
      startFollowedCompaniesUpdate,
    }), store, (prefix) => `${prefix}-request`);

    const searchOperation = controller.search(["示例"]);
    void searchOperation.catch(() => undefined);
    const updateOperation = controller.startUpdate();
    expect(store.getState().selectedChannel.followedCompanies.mutations).toMatchObject({
      search: { active: expect.any(String), failure: null },
      update: { active: expect.any(String), failure: null },
    });

    controller.invalidate();
    update.resolve(updateStatus("running"));
    await updateOperation;
    expect(store.getState().selectedChannel.followedCompanies.updateStatus.status).toBe("idle");
    search.reject(new Error("stale"));
    await searchOperation.catch(() => undefined);
    expect(store.getState().selectedChannel.followedCompanies.mutations.search.failure).toBeNull();
  });

  it("isolates parallel read completion and errors by resource", async () => {
    const overview = deferred<Awaited<ReturnType<FollowedCompaniesClient["readFollowedCompaniesOverview"]>>>();
    const login = deferred<Awaited<ReturnType<FollowedCompaniesClient["readQccLoginStatus"]>>>();
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({
      readFollowedCompaniesOverview: vi.fn(() => overview.promise),
      readQccLoginStatus: vi.fn(() => login.promise),
    }), store);

    const overviewLoad = controller.loadOverview();
    const loginLoad = controller.checkLogin();
    overview.reject(new LocalApiError(503, { code: "overview_failed", message: "failed" }));
    await expect(overviewLoad).rejects.toMatchObject({ code: "overview_failed" });
    expect(store.getState().selectedChannel.followedCompanies.reads).toMatchObject({
      overview: { status: "error", failure: { code: "overview_failed" } },
      login: { status: "loading", failure: null },
    });

    login.resolve({ status: "loggedIn" });
    await loginLoad;
    expect(store.getState().selectedChannel.followedCompanies.reads).toMatchObject({
      overview: { status: "error", failure: { code: "overview_failed" } },
      login: { status: "ready", failure: null },
    });
  });

  it("isolates module-row read state by module", async () => {
    const shareholders = deferred<ModuleRowPageResource>();
    const branches = deferred<ModuleRowPageResource>();
    const listFollowedCompanyModuleRows = vi.fn((_creditCode, module: CompanyModule) => (
      module === "shareholders" ? shareholders.promise : branches.promise
    ));
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({
      readFollowedCompany: vi.fn(async () => detail("A")),
      listFollowedCompanyModuleRows,
    }), store);
    await controller.loadCompany("91310000677833266F");

    const shareholderLoad = controller.loadModuleRows(
      "91310000677833266F", "shareholders",
    );
    const branchLoad = controller.loadModuleRows("91310000677833266F", "branches");
    shareholders.reject(new LocalApiError(503, { code: "rows_failed", message: "failed" }));
    await expect(shareholderLoad).rejects.toMatchObject({ code: "rows_failed" });
    expect(store.getState().selectedChannel.followedCompanies.reads.moduleRows).toMatchObject({
      shareholders: { status: "error", failure: { code: "rows_failed" } },
      branches: { status: "loading", failure: null },
    });

    branches.resolve(rowPage("branch-row"));
    await branchLoad;
    expect(store.getState().selectedChannel.followedCompanies.reads.moduleRows).toMatchObject({
      shareholders: { status: "error", failure: { code: "rows_failed" } },
      branches: { status: "ready", failure: null },
    });
  });

  it("rejects a concurrent same-lane mutation before a second side effect", async () => {
    const first = deferred<CompanyPageResource>();
    const followCompanies = vi.fn(() => first.promise);
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({ followCompanies }), store);
    const request = { searchSessionId: "search-1", selections: [] };

    const pending = controller.follow(request);
    await expect(controller.follow({ ...request, searchSessionId: "search-2" }))
      .rejects.toMatchObject({ code: "request_in_flight" });

    expect(followCompanies).toHaveBeenCalledOnce();
    expect(store.getState().selectedChannel.followedCompanies.mutations.follow.active)
      .toBe(JSON.stringify(request));
    first.resolve({ data: [], nextOffset: null, total: 0 });
    await pending;
  });

  it("resumes a waiting update on the existing update lane and commits its status", async () => {
    const pending = deferred<ReturnType<typeof waitingUpdateStatus>>();
    const resumeFollowedCompaniesUpdate = vi.fn(() => pending.promise);
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({
      resumeFollowedCompaniesUpdate,
    }), store, (prefix) => `${prefix}-1`);

    const resume = controller.resumeUpdate("run-1");
    await expect(controller.startUpdate()).rejects.toMatchObject({ code: "request_in_flight" });
    expect(resumeFollowedCompaniesUpdate).toHaveBeenCalledWith(
      "run-1",
      "followed-companies-update-1",
    );
    pending.resolve(waitingUpdateStatus());

    await expect(resume).resolves.toEqual(waitingUpdateStatus());
    expect(store.getState().selectedChannel.followedCompanies.updateStatus)
      .toEqual(waitingUpdateStatus());
  });

  it("reuses the request ID when retrying the same resume intent after transport failure", async () => {
    const requestIds: string[] = [];
    const resumeFollowedCompaniesUpdate = vi.fn(async (_runId, requestId: string) => {
      requestIds.push(requestId);
      if (requestIds.length === 1) throw new TypeError("network failed");
      return waitingUpdateStatus();
    });
    const store = activeStore();
    let sequence = 0;
    const controller = new FollowedCompaniesController(client({
      resumeFollowedCompaniesUpdate,
    }), store, (prefix) => `${prefix}-${++sequence}`);

    await expect(controller.resumeUpdate("run-1")).rejects.toBeInstanceOf(TypeError);
    await controller.resumeUpdate("run-1");

    expect(requestIds).toEqual([
      "followed-companies-update-1",
      "followed-companies-update-1",
    ]);
  });

  it("keeps lane errors independent and reuses a failed intent request ID only until success", async () => {
    const ids: string[] = [];
    const searchFollowedCompanies = vi.fn(async (_lines, requestId: string) => {
      ids.push(requestId);
      if (ids.length === 1) {
        throw new LocalApiError(503, { code: "search_failed", message: "failed" });
      }
      return { searchSessionId: "search-1", groups: [] };
    });
    const store = activeStore();
    let sequence = 0;
    const controller = new FollowedCompaniesController(client({
      searchFollowedCompanies,
      startFollowedCompaniesUpdate: vi.fn(async () => updateStatus("running")),
    }), store, () => `request-${++sequence}`);

    await expect(controller.search(["示例"])).rejects.toMatchObject({ code: "search_failed" });
    await controller.startUpdate();
    expect(store.getState().selectedChannel.followedCompanies.mutations.search)
      .toMatchObject({ active: null, failure: { code: "search_failed" } });
    expect(store.getState().selectedChannel.followedCompanies.mutations.update.failure).toBeNull();

    await controller.search(["示例"]);
    await controller.search(["示例"]);
    expect(ids).toEqual(["request-1", "request-1", "request-3"]);
    expect(store.getState().selectedChannel.followedCompanies.mutations.search)
      .toEqual({ active: null, failure: null });
  });

  it("does not clear a new account mutation lane when an old mutation settles", async () => {
    const pending = deferred<Awaited<ReturnType<FollowedCompaniesClient["searchFollowedCompanies"]>>>();
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({
      searchFollowedCompanies: vi.fn(() => pending.promise),
    }), store);
    const oldOperation = controller.search(["旧账号"]);
    store.setState((state) => ({
      account: {
        ...active,
        user: { ...active.user!, id: "user-2" },
      },
      selectedChannel: {
        ...state.selectedChannel,
        followedCompanies: {
          ...state.selectedChannel.followedCompanies,
          mutations: {
            ...state.selectedChannel.followedCompanies.mutations,
            search: {
              active: "new-account",
              failure: diagnosticFailure("new_account_error"),
            },
          },
        },
      },
    }));

    pending.resolve({ searchSessionId: "old-search", groups: [] });
    await oldOperation;

    expect(store.getState().selectedChannel.followedCompanies.mutations.search)
      .toMatchObject({ active: "new-account", failure: { code: "new_account_error" } });
  });

  it("soft-invalidates every loading read and active mutation without clearing errors", async () => {
    const overview = deferred<Awaited<ReturnType<FollowedCompaniesClient["readFollowedCompaniesOverview"]>>>();
    const rows = deferred<ModuleRowPageResource>();
    const update = deferred<ReturnType<typeof updateStatus>>();
    let overviewSignal: AbortSignal | undefined;
    let rowsSignal: AbortSignal | undefined;
    const store = activeStore();
    store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        followedCompanies: {
          ...state.selectedChannel.followedCompanies,
          selectedCreditCode: "91310000677833266F",
          reads: {
            ...state.selectedChannel.followedCompanies.reads,
            detail: { status: "error", failure: diagnosticFailure("detail_failed") },
          },
          mutations: {
            ...state.selectedChannel.followedCompanies.mutations,
            search: { active: null, failure: diagnosticFailure("search_failed") },
          },
        },
      },
    }));
    const controller = new FollowedCompaniesController(client({
      readFollowedCompaniesOverview: vi.fn((signal?: AbortSignal) => {
        overviewSignal = signal;
        signal?.addEventListener("abort", () => {
          overview.reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
        return overview.promise;
      }),
      listFollowedCompanyModuleRows: vi.fn((_code, _module, _offset, _limit, signal) => {
        rowsSignal = signal;
        signal?.addEventListener("abort", () => {
          rows.reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
        return rows.promise;
      }),
      startFollowedCompaniesUpdate: vi.fn(() => update.promise),
    }), store);

    const overviewLoad = controller.loadOverview();
    void overviewLoad.catch(() => undefined);
    const rowLoad = controller.loadModuleRows(
      "91310000677833266F", "shareholders",
    );
    void rowLoad.catch(() => undefined);
    const updateOperation = controller.startUpdate();
    controller.invalidate();

    expect(overviewSignal?.aborted).toBe(true);
    expect(rowsSignal?.aborted).toBe(true);
    expect(store.getState().selectedChannel.followedCompanies.reads).toMatchObject({
      overview: { status: "idle", failure: null },
      detail: { status: "error", failure: { code: "detail_failed" } },
      moduleRows: { shareholders: { status: "idle", failure: null } },
    });
    expect(store.getState().selectedChannel.followedCompanies.mutations).toMatchObject({
      search: { active: null, failure: { code: "search_failed" } },
      update: { active: null, failure: null },
    });

    update.resolve(updateStatus("running"));
    await updateOperation;
    await expect(overviewLoad).rejects.toMatchObject({ name: "AbortError" });
    await expect(rowLoad).rejects.toMatchObject({ name: "AbortError" });
  });

  it("does not reuse aborted A promises across an A to B to A company query", async () => {
    const firstA = deferred<CompanyPageResource>();
    const b = deferred<CompanyPageResource>();
    const secondA = deferred<CompanyPageResource>();
    const listFollowedCompanies = vi.fn()
      .mockImplementationOnce(() => firstA.promise)
      .mockImplementationOnce(() => b.promise)
      .mockImplementationOnce(() => secondA.promise);
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({ listFollowedCompanies }), store);

    const a1 = controller.loadCompanies({ followed: true });
    const bLoad = controller.loadCompanies({ followed: false });
    const a2 = controller.loadCompanies({ followed: true });
    expect(listFollowedCompanies).toHaveBeenCalledTimes(3);

    secondA.resolve(page("A-current"));
    b.resolve(page("B-stale"));
    firstA.resolve(page("A-stale"));
    await Promise.all([a1, bLoad, a2]);
    expect(store.getState().selectedChannel.followedCompanies.companies[0]?.name)
      .toBe("A-current");
  });

  it("does not reuse aborted A promises across an A to B to A event query", async () => {
    const firstA = deferred<CompanyEventPageResource>();
    const b = deferred<CompanyEventPageResource>();
    const secondA = deferred<CompanyEventPageResource>();
    const listFollowedCompanyEvents = vi.fn()
      .mockImplementationOnce(() => firstA.promise)
      .mockImplementationOnce(() => b.promise)
      .mockImplementationOnce(() => secondA.promise);
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({ listFollowedCompanyEvents }), store);

    const a1 = controller.loadEvents({ module: "shareholders" });
    const bLoad = controller.loadEvents({ module: "branches" });
    const a2 = controller.loadEvents({ module: "shareholders" });
    expect(listFollowedCompanyEvents).toHaveBeenCalledTimes(3);

    secondA.resolve(eventPage("A-current"));
    b.resolve(eventPage("B-stale"));
    firstA.resolve(eventPage("A-stale"));
    await Promise.all([a1, bLoad, a2]);
    expect(store.getState().selectedChannel.followedCompanies.events[0]?.eventId)
      .toBe("A-current");
  });

  it("keeps the visible detail selection until the pending company succeeds", async () => {
    const companyB = deferred<CompanyDetailResource>();
    const readFollowedCompany = vi.fn()
      .mockResolvedValueOnce(detail("A"))
      .mockImplementationOnce(() => companyB.promise)
      .mockResolvedValueOnce(detail("B", "91310000677833266G"));
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({
      readFollowedCompany,
      listFollowedCompanyModuleRows: vi.fn(async () => rowPage("A-row")),
    }), store);

    await controller.loadCompany("91310000677833266F");
    await controller.loadModuleRows("91310000677833266F", "shareholders");
    const failedB = controller.loadCompany("91310000677833266G");
    expect(store.getState().selectedChannel.followedCompanies).toMatchObject({
      selectedCreditCode: "91310000677833266F",
      selectedCompany: { company: { name: "A" } },
      moduleRows: { shareholders: [{ rowId: "A-row" }] },
    });

    companyB.reject(new LocalApiError(503, { code: "detail_failed", message: "failed" }));
    await expect(failedB).rejects.toMatchObject({ code: "detail_failed" });
    expect(store.getState().selectedChannel.followedCompanies).toMatchObject({
      selectedCreditCode: "91310000677833266F",
      selectedCompany: { company: { name: "A" } },
      moduleRows: { shareholders: [{ rowId: "A-row" }] },
    });

    await controller.loadCompany("91310000677833266G");
    expect(store.getState().selectedChannel.followedCompanies).toMatchObject({
      selectedCreditCode: "91310000677833266G",
      selectedCompany: { company: { name: "B" } },
      moduleRows: {},
    });
  });

  it("keeps the visible detail selection when a pending detail is aborted", async () => {
    const companyB = deferred<CompanyDetailResource>();
    const companyC = deferred<CompanyDetailResource>();
    let bSignal: AbortSignal | undefined;
    const readFollowedCompany = vi.fn((_creditCode, signal?: AbortSignal) => {
      if (readFollowedCompany.mock.calls.length === 1) return Promise.resolve(detail("A"));
      if (readFollowedCompany.mock.calls.length === 2) {
        bSignal = signal;
        signal?.addEventListener("abort", () => {
          companyB.reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
        return companyB.promise;
      }
      return companyC.promise;
    });
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({ readFollowedCompany }), store);
    await controller.loadCompany("91310000677833266F");

    const bLoad = controller.loadCompany("91310000677833266G");
    void bLoad.catch(() => undefined);
    const cLoad = controller.loadCompany("91310000677833266H");
    expect(bSignal?.aborted).toBe(true);
    expect(store.getState().selectedChannel.followedCompanies).toMatchObject({
      selectedCreditCode: "91310000677833266F",
      selectedCompany: { company: { name: "A" } },
    });

    companyC.resolve(detail("C", "91310000677833266H"));
    await cLoad;
    await expect(bLoad).rejects.toMatchObject({ name: "AbortError" });
    expect(store.getState().selectedChannel.followedCompanies).toMatchObject({
      selectedCreditCode: "91310000677833266H",
      selectedCompany: { company: { name: "C" } },
    });
  });

  it("refreshes follow, unfollow, and updated data with the current list and event filters", async () => {
    const unfollowed = { ...company("visible"), followed: false, unfollowedAtMs: 3 };
    const listFollowedCompanies = vi.fn(async () => ({
      data: [unfollowed], nextOffset: null, total: 1,
    }));
    const listFollowedCompanyEvents = vi.fn(async () => eventPage("filtered"));
    const readFollowedCompaniesUpdateStatus = vi.fn(async () => updateStatus("idle"));
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({
      listFollowedCompanies,
      listFollowedCompanyEvents,
      readFollowedCompaniesUpdateStatus,
      followCompanies: vi.fn(async () => ({ data: [], nextOffset: null, total: 0 })),
      unfollowCompany: vi.fn(async () => unfollowed),
    }), store);
    const companyQuery = { followed: false, limit: 25 };
    const eventQuery = {
      creditCode: "91310000677833266F",
      module: "shareholders" as CompanyModule,
      limit: 10,
    };

    await controller.loadCompanies(companyQuery);
    await controller.loadEvents(eventQuery);
    listFollowedCompanies.mockClear();
    listFollowedCompanyEvents.mockClear();

    await controller.follow({ searchSessionId: "search-1", selections: [] });
    await waitForCalls(listFollowedCompanies, 1);
    expect(listFollowedCompanies).toHaveBeenLastCalledWith(
      { ...companyQuery, offset: 0 }, expect.any(AbortSignal),
    );
    expect(listFollowedCompanyEvents).toHaveBeenLastCalledWith(
      { ...eventQuery, offset: 0 }, expect.any(AbortSignal),
    );
    expect(readFollowedCompaniesUpdateStatus).not.toHaveBeenCalled();

    listFollowedCompanies.mockClear();
    listFollowedCompanyEvents.mockClear();
    await controller.unfollow(unfollowed.unifiedSocialCreditCode);
    await waitForCalls(listFollowedCompanies, 1);
    expect(store.getState().selectedChannel.followedCompanies.companies).toEqual([unfollowed]);
    expect(listFollowedCompanyEvents).toHaveBeenLastCalledWith(
      { ...eventQuery, offset: 0 }, expect.any(AbortSignal),
    );

    listFollowedCompanies.mockClear();
    listFollowedCompanyEvents.mockClear();
    await controller.handleUpdated();
    expect(listFollowedCompanies).toHaveBeenLastCalledWith(
      { ...companyQuery, offset: 0 }, expect.any(AbortSignal),
    );
    expect(listFollowedCompanyEvents).toHaveBeenLastCalledWith(
      { ...eventQuery, offset: 0 }, expect.any(AbortSignal),
    );
  });

  it("rejects non-progressing company pagination and closes the page boundary", async () => {
    const listFollowedCompanies = vi.fn()
      .mockResolvedValueOnce({ data: [company("first")], nextOffset: 1, total: 2 })
      .mockResolvedValueOnce({ data: [company("repeat")], nextOffset: 1, total: 2 });
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({ listFollowedCompanies }), store);

    await controller.loadCompanies();
    await expect(controller.loadCompanies({}, true)).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
    expect(store.getState().selectedChannel.followedCompanies.companyNextOffset).toBeNull();
    expect(store.getState().selectedChannel.followedCompanies.companies[0]?.name).toBe("first");
  });

  it("rejects backward event pagination and closes the page boundary", async () => {
    const listFollowedCompanyEvents = vi.fn()
      .mockResolvedValueOnce(eventPage("first", 1, 2))
      .mockResolvedValueOnce(eventPage("backward", 0, 2));
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({ listFollowedCompanyEvents }), store);

    await controller.loadEvents();
    await expect(controller.loadEvents({}, true)).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
    expect(store.getState().selectedChannel.followedCompanies.eventNextOffset).toBeNull();
    expect(store.getState().selectedChannel.followedCompanies.events[0]?.eventId).toBe("first");
  });

  it("rejects module pagination beyond total and closes only that module boundary", async () => {
    const listFollowedCompanyModuleRows = vi.fn()
      .mockResolvedValueOnce(rowPage("first", 1, 2))
      .mockResolvedValueOnce(rowPage("invalid", 3, 2));
    const store = activeStore();
    const controller = new FollowedCompaniesController(client({
      readFollowedCompany: vi.fn(async () => detail("A")),
      listFollowedCompanyModuleRows,
    }), store);
    await controller.loadCompany("91310000677833266F");
    await controller.loadModuleRows("91310000677833266F", "shareholders");

    await expect(controller.loadModuleRows(
      "91310000677833266F", "shareholders", true,
    )).rejects.toMatchObject({ code: "response_contract_invalid" });
    expect(store.getState().selectedChannel.followedCompanies.moduleNextOffsets.shareholders)
      .toBeNull();
    expect(store.getState().selectedChannel.followedCompanies.moduleRows.shareholders?.[0]?.rowId)
      .toBe("first");
  });
});

function diagnosticFailure(code: string): LocalApiError {
  return new LocalApiError(503, {
    code,
    message: `${code} message`,
    action: `Retry ${code}.`,
    retryable: true,
    diagnostic: {
      source: "local-core",
      rawCode: `raw_${code}`,
      rawMessage: `${code} raw detail`,
      rawAction: null,
    },
  });
}

function updateStatus(status: "idle" | "running") {
  return {
    status,
    runId: status === "running" ? "run-1" : null,
    totalCompanies: status === "running" ? 1 : 0,
    completedCompanies: 0,
    currentCompanyName: null,
    currentModule: null,
    stopRequested: false,
    errorCode: null,
    startedAtMs: status === "running" ? 1 : null,
    finishedAtMs: null,
  } as const;
}

function waitingUpdateStatus() {
  return {
    status: "waitingForUser",
    runId: "run-1",
    totalCompanies: 1,
    completedCompanies: 0,
    currentCompanyName: "企业",
    currentModule: "shareholders",
    stopRequested: false,
    errorCode: "human_verification_required",
    startedAtMs: 1,
    finishedAtMs: null,
  } as const;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, reject, resolve };
}

async function waitForCalls(mock: ReturnType<typeof vi.fn>, count: number): Promise<void> {
  for (let attempt = 0; attempt < 20 && mock.mock.calls.length < count; attempt += 1) {
    await Promise.resolve();
  }
  expect(mock).toHaveBeenCalledTimes(count);
}
