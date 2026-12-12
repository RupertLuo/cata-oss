// Boundary: Renderer tests for selected-channel followed-company workflows.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CompanyEventResource,
  CompanyResource,
  CompanySearchResource,
} from "../../../local-backend/selected-channel/followed-companies/contracts";
import { LocalApiError } from "../../../local-backend/local-api-client";
import type { AppFailure } from "../../../local-backend/app-failure";
import { initialFollowedCompaniesState } from "../../../state/selected-channel/followed-companies/state";
import type { FollowedCompaniesState } from "../../../state/selected-channel/followed-companies/state";
import type { FollowedCompaniesActions } from "../../../state/selected-channel/followed-companies/binding";
import { FollowedCompaniesPage } from "./FollowedCompaniesPage";

const surfaceActive = vi.fn();

vi.mock("../../../platform/QccLoginSurface", () => ({
  QccLoginSurface: ({ active }: { active: boolean }) => {
    surfaceActive(active);
    return <div aria-label="企查查登录页面" data-active={String(active)} />;
  },
}));

let observerCallbacks: IntersectionObserverCallback[] = [];

class IntersectionObserverStub implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "100% 0px";
  readonly thresholds = [0];
  disconnect = vi.fn();
  observe = vi.fn();
  takeRecords = vi.fn(() => []);
  unobserve = vi.fn();

  constructor(callback: IntersectionObserverCallback) {
    observerCallbacks.push(callback);
  }
}

beforeEach(() => {
  observerCallbacks = [];
  surfaceActive.mockClear();
  vi.stubGlobal("IntersectionObserver", IntersectionObserverStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function company(
  name = "深圳市腾讯计算机系统有限公司",
  code = "91440300708461136T",
): CompanyResource {
  return {
    unifiedSocialCreditCode: code,
    name,
    status: "存续",
    followed: true,
    followedAtMs: 1_784_412_000_000,
    unfollowedAtMs: null,
    updatedAtMs: 1_784_412_000_000,
  };
}

function event(overrides: Partial<CompanyEventResource> = {}): CompanyEventResource {
  return {
    eventId: "event-1",
    runId: "run-1",
    unifiedSocialCreditCode: "91440300708461136T",
    module: "shareholders",
    severity: "attention",
    changeKind: "changed",
    rowId: "row-1",
    fieldKey: "ratio",
    fieldLabel: "持股比例",
    before: "10%",
    after: "12%",
    discoveredAtMs: 1_784_412_000_000,
    ...overrides,
  };
}

function searchResult(): CompanySearchResource {
  return {
    searchSessionId: "search-1",
    groups: [
      {
        queryId: "query-tencent",
        originalQuery: "腾讯",
        candidates: [{
          candidateId: "candidate-tencent",
          name: "深圳市腾讯计算机系统有限公司",
          unifiedSocialCreditCode: "91440300708461136T",
          status: "存续",
          legalRepresentative: "马化腾",
          region: "广东省深圳市",
          registeredCapital: "6500万元人民币",
          establishedOn: "1998-11-11",
        }],
      },
      {
        queryId: "query-alibaba",
        originalQuery: "阿里",
        candidates: [],
      },
    ],
  };
}

function actions(overrides: Partial<FollowedCompaniesActions> = {}): FollowedCompaniesActions {
  return {
    load: vi.fn(async () => undefined),
    prepareLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
    finishLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
    checkLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
    search: vi.fn(async () => searchResult()),
    confirm: vi.fn(async () => undefined),
    unfollow: vi.fn(async () => undefined),
    startUpdate: vi.fn(async () => undefined),
    stopUpdate: vi.fn(async () => undefined),
    resumeUpdate: vi.fn(async () => ({
      status: "waitingForUser" as const,
      runId: "run-1",
      totalCompanies: 1,
      completedCompanies: 0,
      currentCompanyName: "企业",
      currentModule: "overview" as const,
      stopRequested: false,
      errorCode: "human_verification_required",
      startedAtMs: 1,
      finishedAtMs: null,
    })),
    loadMoreCompanies: vi.fn(async () => undefined),
    loadMoreEvents: vi.fn(async () => undefined),
    loadCompany: vi.fn(async () => undefined),
    loadModuleRows: vi.fn(async () => undefined),
    ...overrides,
  };
}

function channel(): FollowedCompaniesState {
  return {
    ...initialFollowedCompaniesState(),
    loginStatus: "loggedIn" as const,
    reads: {
      ...initialFollowedCompaniesState().reads,
      overview: { status: "ready" as const, failure: null },
      companies: { status: "ready" as const, failure: null },
      events: { status: "ready" as const, failure: null },
      login: { status: "ready" as const, failure: null },
      updateStatus: { status: "ready" as const, failure: null },
    },
  };
}

describe("FollowedCompaniesPage", () => {
  it("keeps local data visible and localizes service unavailability", () => {
    const state = channel();
    state.companies = [company()];
    state.reads.login = {
      status: "error",
      failure: {
        ...failure("followed_companies_unavailable"),
        message: "关注企业功能暂时不可用。",
        action: "请重启 Cata 后重试。",
      },
    };
    render(<FollowedCompaniesPage active actions={actions()} channel={state} />);

    expect(screen.getAllByText("深圳市腾讯计算机系统有限公司").length).toBeGreaterThan(0);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("关注企业功能暂时不可用。");
    expect(alert).toHaveTextContent("请重启 Cata 后重试。");
    expect(alert).not.toHaveTextContent("followed_companies_unavailable raw detail");
    expect(alert).not.toHaveTextContent("raw_followed_companies_unavailable");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("lets the user retry after the page connection load failed", () => {
    const pageActions = actions();
    const local = channel();
    local.reads.login = { status: "error", failure: failure("offline") };
    render(<FollowedCompaniesPage active actions={pageActions} channel={local} />);

    fireEvent.click(screen.getByRole("button", { name: "重新加载关注企业" }));

    expect(pageActions.load).toHaveBeenCalledOnce();
  });

  it("deduplicates shared Followed Companies capability failures across all visible lanes", () => {
    const pageActions = actions();
    const state = channel();
    const unavailable = {
      ...failure("followed_companies_unavailable"),
      message: "关注企业功能暂时不可用。",
      action: "请重启 Cata 后重试。",
    };
    state.companies = [company()];
    state.events = [event()];
    state.reads.overview = { status: "error", failure: unavailable };
    state.reads.companies = { status: "error", failure: unavailable };
    state.reads.events = { status: "error", failure: unavailable };
    state.reads.login = { status: "error", failure: unavailable };
    state.reads.updateStatus = { status: "error", failure: unavailable };
    state.mutations.membership = { active: null, failure: unavailable };
    state.mutations.update = { active: null, failure: unavailable };
    render(<FollowedCompaniesPage active actions={pageActions} channel={state} />);

    expect(screen.getAllByText("深圳市腾讯计算机系统有限公司").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "followed_companies_unavailable",
    );
    fireEvent.click(screen.getByRole("button", { name: "重新加载关注企业" }));
    expect(pageActions.load).toHaveBeenCalledOnce();
  });

  it("keeps distinct simultaneous Followed Companies lane failures visible", () => {
    const state = channel();
    state.reads.overview = { status: "error", failure: failure("company_metrics_failed") };
    state.reads.login = { status: "error", failure: failure("qcc_login_failed") };
    state.mutations.update = { active: null, failure: failure("company_update_failed") };
    render(<FollowedCompaniesPage active actions={actions()} channel={state} />);

    expect(screen.getAllByRole("alert").map((alert) => alert.dataset.errorCode)).toEqual([
      "qcc_login_failed",
      "company_update_failed",
      "company_metrics_failed",
    ]);
  });

  it("keeps local companies and events readable while QCC is logged out", () => {
    const pageActions = actions();
    const local = channel();
    local.loginStatus = "loggedOut";
    local.companies = [company()];
    local.events = [event()];
    local.overview = {
      followedCompanyCount: 1,
      latestRunEventCount: 3,
      attentionEventCount: 2,
      needsAttentionCompanyCount: 1,
      lastUpdateAtMs: 1_784_412_000_000,
    };

    render(<FollowedCompaniesPage active actions={pageActions} channel={local} />);

    const followedCompanies = within(screen.getByRole("region", { name: "已关注企业" }));
    expect(followedCompanies.getByText("深圳市腾讯计算机系统有限公司")).toBeVisible();
    expect(followedCompanies.queryByText("91440300708461136T")).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "企业变化事件" }))
      .getByRole("button", { name: /股东信息.*run-1/ })).toBeVisible();
    expect(screen.getByText("企查查未登录")).toBeVisible();
    expect(screen.queryByText(/QCC/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加关注" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "更新全部" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", {
      name: "取消关注 深圳市腾讯计算机系统有限公司",
    }));
    expect(pageActions.unfollow).toHaveBeenCalledWith("91440300708461136T");
  });

  it("locks managed browser actions while the automatic login check is loading", () => {
    const state = channel();
    state.reads.login = { status: "loading", failure: null };
    render(<FollowedCompaniesPage active actions={actions()} channel={state} />);

    expect(screen.getByRole("button", { name: "登录企查查" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "添加关注" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "更新全部" })).toBeDisabled();
  });

  it("opens a loading embedded reader immediately and requests only the selected company", () => {
    const loadCompany = vi.fn(() => new Promise(() => undefined));
    const pageActions = { ...actions(), loadCompany, loadModuleRows: vi.fn() };
    const local = channel();
    local.companies = [company()];
    local.reads.detail = { status: "loading", failure: null };

    render(<FollowedCompaniesPage active actions={pageActions} channel={local} />);
    fireEvent.click(screen.getByRole("button", {
      name: "查看详情 深圳市腾讯计算机系统有限公司",
    }));

    expect(screen.getByRole("region", { name: "企业详情" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "企业详情" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "企业详情" }))
      .getByRole("status")).toHaveTextContent("正在读取企业详情");
    expect(loadCompany).toHaveBeenCalledOnce();
    expect(loadCompany).toHaveBeenCalledWith("91440300708461136T");
  });

  it("returns to the loaded list when the initial detail request fails", async () => {
    const local = channel();
    local.companies = [company()];
    render(<FollowedCompaniesPage
      active
      actions={actions({ loadCompany: vi.fn(async () => { throw new Error("failed"); }) })}
      channel={local}
    />);

    fireEvent.click(screen.getByRole("button", {
      name: "查看详情 深圳市腾讯计算机系统有限公司",
    }));

    await waitFor(() => expect(screen.queryByRole("region", { name: "企业详情" }))
      .not.toBeInTheDocument());
    expect(screen.getByRole("region", { name: "已关注企业" })).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("企业详情读取失败，已返回企业列表");
  });

  it("returns to the list and restores its vertical scroll position", () => {
    const local = channel();
    local.companies = [company()];
    local.reads.detail = { status: "loading", failure: null };

    const view = render(<FollowedCompaniesPage active actions={actions()} channel={local} />);
    const scroll = view.container.querySelector(".followed-companies-scroll") as HTMLDivElement;
    scroll.scrollTop = 420;
    const trigger = screen.getByRole("button", {
      name: "查看详情 深圳市腾讯计算机系统有限公司",
    });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "返回企业列表" }));

    expect(screen.queryByRole("region", { name: "企业详情" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "已关注企业" })).toBeVisible();
    expect(scroll.scrollTop).toBe(420);
  });

  it("groups loaded events by company, module, and run without exposing peer analysis", () => {
    const local = channel();
    const secondCode = "91310000677833266G";
    local.companies = [company(), company("另一家企业", secondCode)];
    local.events = [
      event({ eventId: "shareholder-1", module: "shareholders", runId: "run-1" }),
      event({ eventId: "shareholder-2", module: "shareholders", runId: "run-1",
        fieldKey: "name", fieldLabel: "股东名称", before: null, after: { name: "张三" } }),
      event({ eventId: "branch-1", module: "branches", runId: "run-1" }),
      event({ eventId: "peer-1", module: "peerAnalysis", runId: "run-1" }),
      event({ eventId: "shareholder-run-2", module: "shareholders", runId: "run-2" }),
      event({ eventId: "second-company", unifiedSocialCreditCode: secondCode,
        module: "shareholders", runId: "run-1" }),
    ];

    const pageActions = actions();
    const view = render(<FollowedCompaniesPage active actions={pageActions} channel={local} />);

    const eventRegion = screen.getByRole("region", { name: "企业变化事件" });
    const groups = within(eventRegion).getAllByRole("button", { name: /run-1/ });
    expect(groups).toHaveLength(3);
    expect(groups[0]).toHaveAccessibleName(/股东信息/);
    expect(groups[1]).toHaveAccessibleName(/分支机构/);
    expect(groups[2]).toHaveAccessibleName(/另一家企业.*股东信息/);
    expect(within(eventRegion).getByRole("button", { name: /股东信息.*run-2/ }))
      .toBeVisible();
    expect(within(eventRegion).queryByText("同业分析")).not.toBeInTheDocument();

    fireEvent.click(groups[0]);
    const atoms = within(eventRegion).getByRole("region", {
      name: /股东信息.*run-1.*原子明细/,
    });
    expect(atoms).toHaveTextContent("股东名称");
    expect(atoms).toHaveTextContent("变更前");
    expect(atoms).toHaveTextContent("变更后");
    expect(atoms).toHaveTextContent("需关注");
    expect(within(atoms).getAllByRole("time")).toHaveLength(2);
    expect(within(eventRegion).getByText((_, element) => (
      element?.tagName === "PRE" && element.textContent === '{\n  "name": "张三"\n}'
    ))).toBeVisible();
    expect(within(eventRegion).queryByText("[object Object]")).not.toBeInTheDocument();

    view.rerender(<FollowedCompaniesPage
      active
      actions={pageActions}
      channel={{
        ...local,
        events: [...local.events, event({
          eventId: "shareholder-3",
          module: "shareholders",
          runId: "run-1",
          fieldLabel: "认缴金额",
        })],
      }}
    />);
    expect(within(eventRegion).getByRole("region", {
      name: /股东信息.*run-1.*原子明细/,
    })).toHaveTextContent("认缴金额");
  });

  it("renders four overview metrics and stable loading, empty, and error states", () => {
    const state = channel();
    state.overview = {
      followedCompanyCount: 12,
      latestRunEventCount: 8,
      attentionEventCount: 3,
      needsAttentionCompanyCount: 2,
      lastUpdateAtMs: null,
    };
    const view = render(<FollowedCompaniesPage active actions={actions()} channel={state} />);
    const metrics = screen.getByRole("region", { name: "关注企业指标" });
    expect(within(metrics).getByText("关注企业数").parentElement).toHaveTextContent("12");
    expect(within(metrics).getByText("本轮新增事件").parentElement).toHaveTextContent("8");
    expect(within(metrics).getByText("需关注事件").parentElement).toHaveTextContent("3");
    expect(within(metrics).getByText("未更新或异常企业").parentElement).toHaveTextContent("2");

    view.rerender(<FollowedCompaniesPage
      active
      actions={actions()}
      channel={{
        ...state,
        overview: null,
        reads: { ...state.reads, overview: { status: "loading", failure: null } },
      }}
    />);
    expect(within(metrics).getByText("正在读取指标…")).toBeVisible();
    expect(within(metrics).queryByText("0")).not.toBeInTheDocument();

    view.rerender(<FollowedCompaniesPage
      active
      actions={actions()}
      channel={{
        ...state,
        overview: null,
        reads: { ...state.reads, overview: { status: "ready", failure: null } },
      }}
    />);
    expect(within(metrics).getByText("暂无指标数据")).toBeVisible();

    view.rerender(<FollowedCompaniesPage
      active
      actions={actions()}
      channel={{
        ...state,
        overview: null,
        reads: {
          ...state.reads,
          overview: { status: "error", failure: failure("raw_backend_message") },
        },
      }}
    />);
    expect(within(metrics).getByRole("alert")).toHaveTextContent("指标读取失败");
    expect(within(metrics).getByRole("alert")).toHaveTextContent("本次操作未完成。");
    expect(within(metrics).getByRole("alert")).not.toHaveTextContent("raw_backend_message message");
    expect(within(metrics).getByRole("alert")).not.toHaveTextContent("raw_raw_backend_message");
    expect(screen.getByText("raw_raw_backend_message")).not.toBeVisible();
  });

  it("retains old overview values while exposing refresh and error state", () => {
    const state = channel();
    state.overview = {
      followedCompanyCount: 7,
      latestRunEventCount: 4,
      attentionEventCount: 2,
      needsAttentionCompanyCount: 1,
      lastUpdateAtMs: null,
    };
    state.reads.overview = { status: "loading", failure: null };
    const view = render(<FollowedCompaniesPage active actions={actions()} channel={state} />);
    const metrics = screen.getByRole("region", { name: "关注企业指标" });
    expect(within(metrics).getByText("关注企业数").parentElement).toHaveTextContent("7");
    expect(within(metrics).getByRole("status")).toHaveTextContent("正在刷新指标");

    view.rerender(<FollowedCompaniesPage
      active
      actions={actions()}
      channel={{
        ...state,
        reads: {
          ...state.reads,
          overview: { status: "error", failure: failure("raw_overview_error") },
        },
      }}
    />);
    expect(within(metrics).getByText("关注企业数").parentElement).toHaveTextContent("7");
    expect(within(metrics).getByRole("alert")).toHaveTextContent("指标刷新失败");
    expect(within(metrics).getByRole("alert")).toHaveTextContent("本次操作未完成。");
    expect(within(metrics).getByRole("alert")).not.toHaveTextContent("raw_overview_error message");
    expect(within(metrics).getByRole("alert")).not.toHaveTextContent("raw_raw_overview_error");
    expect(screen.getByText("raw_raw_overview_error")).not.toBeVisible();
  });

  it("preserves 200 trimmed lines in order without merging duplicates", async () => {
    const search = vi.fn(async () => ({ searchSessionId: "session", groups: [] }));
    const pageActions = actions({ search });
    render(<FollowedCompaniesPage active actions={pageActions} channel={channel()} />);
    fireEvent.click(screen.getByRole("button", { name: "添加关注" }));
    const lines = Array.from({ length: 200 }, (_, index) => ` 企业 ${index % 3} `);
    fireEvent.change(screen.getByRole("textbox", { name: "企业名称或统一社会信用代码" }), {
      target: { value: lines.join("\n") },
    });
    fireEvent.click(screen.getByRole("button", { name: "搜索企业" }));

    await waitFor(() => expect(search).toHaveBeenCalledOnce());
    expect(search).toHaveBeenCalledWith(lines.map((line) => line.trim()));
  });

  it("rejects more than 200 non-empty lines without starting a search", () => {
    const search = vi.fn(async () => ({ searchSessionId: "session", groups: [] }));
    render(<FollowedCompaniesPage active actions={actions({ search })} channel={channel()} />);
    fireEvent.click(screen.getByRole("button", { name: "添加关注" }));
    fireEvent.change(screen.getByRole("textbox", { name: "企业名称或统一社会信用代码" }), {
      target: { value: Array.from({ length: 201 }, (_, index) => `企业${index}`).join("\n") },
    });
    fireEvent.click(screen.getByRole("button", { name: "搜索企业" }));

    expect(screen.getByRole("alert")).toHaveTextContent("一次最多搜索 200 家企业");
    expect(search).not.toHaveBeenCalled();
  });

  it("requires one explicit decision per query and never starts an automatic update", async () => {
    const confirm = vi.fn(async () => undefined);
    const pageActions = actions({ confirm });
    render(<FollowedCompaniesPage active actions={pageActions} channel={channel()} />);
    fireEvent.click(screen.getByRole("button", { name: "添加关注" }));
    expect(screen.getByRole("dialog", { name: "添加关注企业" }))
      .toHaveAttribute("data-swipe-direction", "right");
    fireEvent.change(screen.getByRole("textbox", { name: "企业名称或统一社会信用代码" }), {
      target: { value: "腾讯\n阿里" },
    });
    fireEvent.click(screen.getByRole("button", { name: "搜索企业" }));

    const tencent = await screen.findByRole("group", { name: "腾讯的候选企业" });
    const alibaba = screen.getByRole("group", { name: "阿里的候选企业" });
    const submit = screen.getByRole("button", { name: "确认关注" });
    expect(submit).toBeDisabled();
    const tencentCandidate = within(tencent).getByRole("radio", {
      name: /深圳市腾讯计算机系统有限公司/,
    });
    expect(tencentCandidate).toHaveAttribute("data-catalyst-radio");
    fireEvent.click(tencentCandidate);
    expect(submit).toBeDisabled();
    expect(within(alibaba).getByText("未找到候选企业")).toBeVisible();
    fireEvent.click(within(alibaba).getByRole("radio", { name: "跳过" }));
    fireEvent.click(submit);

    await waitFor(() => expect(confirm).toHaveBeenCalledWith({
      searchSessionId: "search-1",
      selections: [{ queryId: "query-tencent", candidateId: "candidate-tencent" }],
    }));
    expect(pageActions.startUpdate).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加关注企业" }))
      .not.toBeInTheDocument());
  });

  it("shows missing search-page credit codes and explains confirmation-time validation", async () => {
    const pending = deferred<void>();
    const result = searchResult();
    result.groups[0].candidates[0].unifiedSocialCreditCode = null;
    render(<FollowedCompaniesPage
      active
      actions={actions({
        confirm: vi.fn(() => pending.promise),
        search: vi.fn(async () => result),
      })}
      channel={channel()}
    />);
    fireEvent.click(screen.getByRole("button", { name: "添加关注" }));
    fireEvent.change(screen.getByRole("textbox", {
      name: "企业名称或统一社会信用代码",
    }), { target: { value: "腾讯\n阿里" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索企业" }));

    const tencent = await screen.findByRole("group", { name: "腾讯的候选企业" });
    expect(within(tencent).getByText(/确认后获取/)).toBeVisible();
    fireEvent.click(within(tencent).getByRole("radio", {
      name: /深圳市腾讯计算机系统有限公司/,
    }));
    fireEvent.click(screen.getAllByRole("radio", { name: "跳过" })[1]);
    fireEvent.click(screen.getByRole("button", { name: "确认关注" }));

    expect(screen.getByRole("button", { name: "核验并保存中…" })).toBeDisabled();
    await act(async () => pending.resolve());
  });

  it("invalidates an old search session as soon as the batch input changes", async () => {
    render(<FollowedCompaniesPage active actions={actions()} channel={channel()} />);
    fireEvent.click(screen.getByRole("button", { name: "添加关注" }));
    const input = screen.getByRole("textbox", { name: "企业名称或统一社会信用代码" });
    fireEvent.change(input, { target: { value: "腾讯\n阿里" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索企业" }));
    fireEvent.click(await screen.findByRole("radio", {
      name: /深圳市腾讯计算机系统有限公司/,
    }));
    fireEvent.click(screen.getAllByRole("radio", { name: "跳过" })[1]);
    expect(screen.getByRole("button", { name: "确认关注" })).toBeEnabled();

    fireEvent.change(input, { target: { value: "腾讯控股" } });
    expect(screen.getByRole("button", { name: "确认关注" })).toBeDisabled();
    expect(screen.queryByRole("group", { name: "腾讯的候选企业" })).not.toBeInTheDocument();
  });

  it("does not restore an obsolete search when input changes while it is pending", async () => {
    const firstSearch = deferred<CompanySearchResource>();
    const search = vi.fn()
      .mockImplementationOnce(() => firstSearch.promise)
      .mockResolvedValueOnce({
        searchSessionId: "search-2",
        groups: [{ queryId: "query-b", originalQuery: "字节", candidates: [] }],
      });
    render(<FollowedCompaniesPage active actions={actions({ search })} channel={channel()} />);
    fireEvent.click(screen.getByRole("button", { name: "添加关注" }));
    const input = screen.getByRole("textbox", { name: "企业名称或统一社会信用代码" });
    fireEvent.change(input, { target: { value: "腾讯" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索企业" }));

    fireEvent.change(input, { target: { value: "字节" } });
    await act(async () => firstSearch.resolve(searchResult()));

    expect(input).toHaveValue("字节");
    expect(screen.queryByRole("group", { name: "腾讯的候选企业" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认关注" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "搜索企业" }));
    expect(await screen.findByRole("group", { name: "字节的候选企业" })).toBeVisible();
  });

  it("renders duplicate normalized queries with unique DOM identities and one Local Backend selection", async () => {
    const duplicateResult: CompanySearchResource = {
      searchSessionId: "duplicate-session",
      groups: [searchResult().groups[0], searchResult().groups[0]],
    };
    const confirm = vi.fn(async () => undefined);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<FollowedCompaniesPage
      active
      actions={actions({ confirm, search: vi.fn(async () => duplicateResult) })}
      channel={channel()}
    />);
    fireEvent.click(screen.getByRole("button", { name: "添加关注" }));
    fireEvent.change(screen.getByRole("textbox", {
      name: "企业名称或统一社会信用代码",
    }), { target: { value: "腾讯\n腾讯" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索企业" }));

    const groups = await screen.findAllByRole("group", { name: "腾讯的候选企业" });
    expect(groups).toHaveLength(2);
    const candidateRadios = groups.map((group) => within(group).getByRole("radio", {
      name: /深圳市腾讯计算机系统有限公司/,
    }));
    const groupNames = groups.map((group) => (
      group.querySelector<HTMLInputElement>("input[name]")?.name
    ));
    expect(new Set(groupNames)).toHaveProperty("size", 2);
    fireEvent.click(candidateRadios[0]);
    expect(candidateRadios[0]).toBeChecked();
    expect(candidateRadios[1]).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "确认关注" }));

    await waitFor(() => expect(confirm).toHaveBeenCalledWith({
      searchSessionId: "duplicate-session",
      selections: [{ queryId: "query-tencent", candidateId: "candidate-tencent" }],
    }));
    expect(consoleError.mock.calls.flat().join(" ")).not.toContain(
      "Encountered two children with the same key",
    );
    consoleError.mockRestore();
  });

  it("allows duplicate normalized queries to share an all-skip decision", async () => {
    const duplicateResult: CompanySearchResource = {
      searchSessionId: "duplicate-session",
      groups: [searchResult().groups[0], searchResult().groups[0]],
    };
    const confirm = vi.fn(async () => undefined);
    render(<FollowedCompaniesPage
      active
      actions={actions({ confirm, search: vi.fn(async () => duplicateResult) })}
      channel={channel()}
    />);
    fireEvent.click(screen.getByRole("button", { name: "添加关注" }));
    fireEvent.change(screen.getByRole("textbox", {
      name: "企业名称或统一社会信用代码",
    }), { target: { value: "腾讯\n腾讯" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索企业" }));
    const groups = await screen.findAllByRole("group", { name: "腾讯的候选企业" });
    fireEvent.click(within(groups[0]).getByRole("radio", { name: "跳过" }));
    fireEvent.click(screen.getByRole("button", { name: "确认关注" }));

    await waitFor(() => expect(confirm).toHaveBeenCalledWith({
      searchSessionId: "duplicate-session",
      selections: [],
    }));
  });

  it("keeps input and maps an expired confirmation to stable copy", async () => {
    const confirm = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "followed_companies_candidate_expired",
        message: "raw message",
        action: "raw action",
      });
    });
    render(<FollowedCompaniesPage active actions={actions({ confirm })} channel={channel()} />);
    fireEvent.click(screen.getByRole("button", { name: "添加关注" }));
    const input = screen.getByRole("textbox", { name: "企业名称或统一社会信用代码" });
    fireEvent.change(input, { target: { value: "腾讯\n阿里" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索企业" }));
    fireEvent.click(await screen.findByRole("radio", {
      name: /深圳市腾讯计算机系统有限公司/,
    }));
    fireEvent.click(screen.getAllByRole("radio", { name: "跳过" })[1]);
    fireEvent.click(screen.getByRole("button", { name: "确认关注" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("候选企业已过期。");
    expect(screen.getByRole("alert")).toHaveTextContent("请重新搜索并选择企业。");
    expect(input).toHaveValue("腾讯\n阿里");
    expect(screen.queryByText("raw message")).not.toBeInTheDocument();
    expect(screen.queryByText("raw action")).not.toBeInTheDocument();
  });

  it("prepares before showing login and checks without hiding when still logged out", async () => {
    const pending = deferred<{ status: "loggedOut" }>();
    const prepareLogin = vi.fn(() => pending.promise);
    const checkLogin = vi.fn(async () => ({ status: "loggedOut" as const }));
    render(<FollowedCompaniesPage
      active
      actions={actions({ prepareLogin, checkLogin })}
      channel={{ ...channel(), loginStatus: "loggedOut" }}
    />);
    fireEvent.click(screen.getByRole("button", { name: "登录企查查" }));
    expect(screen.queryByLabelText("企查查登录页面")).not.toBeInTheDocument();
    await act(async () => pending.resolve({ status: "loggedOut" }));
    expect(await screen.findByLabelText("企查查登录页面")).toHaveAttribute("data-active", "true");

    fireEvent.click(screen.getByRole("button", { name: "完成登录检查" }));
    expect(await screen.findByRole("status")).toHaveTextContent("尚未检测到企查查登录，请完成登录后重试");
    expect(screen.getByLabelText("企查查登录页面")).toHaveAttribute("data-active", "true");
  });

  it("renders a login read failure only once while the login surface is open", async () => {
    const state = channel();
    state.reads.login = {
      status: "error",
      failure: failure("qcc_login_check_failed"),
    };
    render(<FollowedCompaniesPage
      active
      actions={actions({
        prepareLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
      })}
      channel={state}
    />);

    expect(screen.getAllByRole("alert")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "登录企查查" }));
    await screen.findByLabelText("企查查登录页面");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("finishes before hiding the login surface and hides after finish failure", async () => {
    const order: string[] = [];
    const finish = deferred<{ status: "loggedOut" }>();
    const finishLogin = vi.fn(() => {
      order.push("finish");
      return finish.promise;
    });
    const view = render(<FollowedCompaniesPage
      active
      actions={actions({ finishLogin })}
      channel={{ ...channel(), loginStatus: "loggedOut" }}
    />);
    fireEvent.click(screen.getByRole("button", { name: "登录企查查" }));
    await screen.findByLabelText("企查查登录页面");
    surfaceActive.mockClear();

    view.rerender(<FollowedCompaniesPage
      active={false}
      actions={actions({ finishLogin })}
      channel={{ ...channel(), loginStatus: "loggedOut" }}
    />);
    expect(order).toEqual(["finish"]);
    expect(surfaceActive).not.toHaveBeenCalledWith(false);
    await act(async () => finish.reject(new Error("finish failed")));
    await waitFor(() => expect(surfaceActive).toHaveBeenCalledWith(false));
  });

  it("releases the login lease on a successful check so login can be reopened", async () => {
    const checkLogin = vi.fn(async () => ({ status: "loggedIn" as const }));
    const finishLogin = vi.fn(async () => ({ status: "loggedIn" as const }));
    render(<FollowedCompaniesPage
      active
      actions={actions({ checkLogin, finishLogin })}
      channel={{ ...channel(), loginStatus: "loggedOut" }}
    />);
    fireEvent.click(screen.getByRole("button", { name: "登录企查查" }));
    await screen.findByLabelText("企查查登录页面");
    fireEvent.click(screen.getByRole("button", { name: "完成登录检查" }));
    // A successful check must finish (release) the managed-login lease, not just
    // mark it released locally, otherwise the shared QCC gate stays locked.
    await waitFor(() => expect(finishLogin).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByLabelText("企查查登录页面"))
      .not.toBeInTheDocument());

    // The lease was released, so login reopens and an explicit close finishes again.
    fireEvent.click(screen.getByRole("button", { name: "登录企查查" }));
    await screen.findByLabelText("企查查登录页面");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(finishLogin).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(surfaceActive).toHaveBeenCalledWith(false));
    await waitFor(() => expect(screen.queryByLabelText("企查查登录页面"))
      .not.toBeInTheDocument());
  });

  it("starts, stops, and unfollows only through the matching actions", async () => {
    const pageActions = actions();
    const state = channel();
    state.companies = [company()];
    const view = render(<FollowedCompaniesPage active actions={pageActions} channel={state} />);
    fireEvent.click(screen.getByRole("button", { name: "更新全部" }));
    expect(pageActions.startUpdate).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "取消关注 深圳市腾讯计算机系统有限公司" }));
    expect(pageActions.unfollow).toHaveBeenCalledWith("91440300708461136T");

    view.rerender(<FollowedCompaniesPage
      active
      actions={pageActions}
      channel={{
        ...state,
        updateStatus: {
          status: "running",
          runId: "run-1",
          totalCompanies: 5,
          completedCompanies: 2,
          currentCompanyName: "深圳市腾讯计算机系统有限公司",
          currentModule: "shareholders",
          stopRequested: false,
          errorCode: null,
          startedAtMs: 1,
          finishedAtMs: null,
        },
      }}
    />);
    const progress = screen.getByRole("status");
    expect(progress).toHaveTextContent("深圳市腾讯计算机系统有限公司");
    expect(progress).toHaveTextContent("股东信息");
    expect(progress).toHaveTextContent("2 / 5");
    fireEvent.click(screen.getByRole("button", { name: "停止更新" }));
    expect(pageActions.stopUpdate).toHaveBeenCalledOnce();
  });

  it("locks login and add while an update owns the shared QCC gate", () => {
    const state = channel();
    state.updateStatus = {
      status: "running",
      runId: "run-1",
      totalCompanies: 1,
      completedCompanies: 0,
      currentCompanyName: "深圳市腾讯计算机系统有限公司",
      currentModule: "overview",
      stopRequested: false,
      errorCode: null,
      startedAtMs: 1,
      finishedAtMs: null,
    };
    render(<FollowedCompaniesPage active actions={actions()} channel={state} />);

    expect(screen.getByRole("button", { name: "登录企查查" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "添加关注" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "停止更新" })).toBeEnabled();
  });

  it("locks the underlying QCC actions while the login surface is open", async () => {
    render(<FollowedCompaniesPage active actions={actions()} channel={channel()} />);

    fireEvent.click(screen.getByRole("button", { name: "登录企查查" }));
    await screen.findByLabelText("企查查登录页面");

    expect(screen.getByRole("button", { name: "登录企查查" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "添加关注" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "更新全部" })).toBeDisabled();
  });

  it("locks the underlying QCC actions while the add drawer is open", () => {
    render(<FollowedCompaniesPage active actions={actions()} channel={channel()} />);

    fireEvent.click(screen.getByRole("button", { name: "添加关注" }));

    expect(screen.getByRole("button", { hidden: true, name: "登录企查查" })).toBeDisabled();
    expect(screen.getByRole("button", { hidden: true, name: "添加关注" })).toBeDisabled();
    expect(screen.getByRole("button", { hidden: true, name: "更新全部" })).toBeDisabled();
  });

  it.each(["search", "follow"] as const)(
    "locks all QCC actions while the %s mutation owns the shared gate",
    (lane) => {
      const state = channel();
      state.mutations[lane] = { active: `${lane}-1`, failure: null };
      render(<FollowedCompaniesPage active actions={actions()} channel={state} />);

      expect(screen.getByRole("button", { name: "登录企查查" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "添加关注" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "更新全部" })).toBeDisabled();
    },
  );

  it("maps a failed update to stable copy and an adjacent structured error", () => {
    const state = channel();
    state.updateStatus = {
      status: "failed",
      runId: "run-1",
      totalCompanies: 3,
      completedCompanies: 1,
      currentCompanyName: null,
      currentModule: null,
      stopRequested: false,
      errorCode: "raw_qcc_failure",
      startedAtMs: 1,
      finishedAtMs: 2,
    };
    render(<FollowedCompaniesPage active actions={actions()} channel={state} />);

    expect(screen.getByText("本次更新未完成，请稍后重试。")).toBeInTheDocument();
    expect(screen.queryByText("raw_qcc_failure")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveAttribute("data-error-code", "raw_qcc_failure");
  });

  it("maps a partial update to stable copy and an adjacent structured error", () => {
    const state = channel();
    state.updateStatus = {
      status: "partial",
      runId: "run-1",
      totalCompanies: 3,
      completedCompanies: 2,
      currentCompanyName: null,
      currentModule: null,
      stopRequested: false,
      errorCode: "raw_partial_failure",
      startedAtMs: 1,
      finishedAtMs: 2,
    };
    render(<FollowedCompaniesPage active actions={actions()} channel={state} />);

    expect(screen.getByText("本次更新部分完成，请查看未更新或异常企业。")).toBeInTheDocument();
    expect(screen.queryByText("raw_partial_failure")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveAttribute("data-error-code", "raw_partial_failure");
  });

  it("shows independent login and update-status diagnostics", () => {
    const state = channel();
    state.reads.login = { status: "error", failure: failure("raw_login_read") };
    state.reads.updateStatus = { status: "error", failure: failure("raw_update_read") };
    render(<FollowedCompaniesPage active actions={actions()} channel={state} />);

    expect(screen.getAllByRole("alert")).toHaveLength(2);
    expect(screen.getAllByRole("alert")[0]).toHaveTextContent("本次操作未完成。");
    expect(screen.getAllByRole("alert")[1]).toHaveTextContent("本次操作未完成。");
    expect(screen.getAllByRole("alert")[0]).not.toHaveTextContent("raw_login_read message");
    expect(screen.getAllByRole("alert")[1]).not.toHaveTextContent("raw_update_read message");
    expect(screen.getByText("raw_raw_login_read")).not.toBeVisible();
    expect(screen.getByText("raw_raw_update_read")).not.toBeVisible();
  });

  it("does not dedupe the same diagnostic across independent operation lanes", () => {
    const state = channel();
    state.reads.login = { status: "error", failure: failure("qcc_browser_unavailable") };
    state.mutations.membership = {
      active: null,
      failure: failure("qcc_browser_unavailable"),
    };
    render(<FollowedCompaniesPage active actions={actions()} channel={state} />);

    expect(screen.getAllByRole("alert")).toHaveLength(2);
    expect(screen.getAllByRole("alert")[0]).toHaveTextContent(
      "企查查登录状态读取失败，本地数据仍可查看",
    );
    expect(screen.getAllByRole("alert")[1]).toHaveTextContent(
      "关注企业成员操作失败",
    );
  });

  it("loads each next page once near the end and preserves existing rows while loading", async () => {
    const companiesPending = deferred<void>();
    const eventsPending = deferred<void>();
    const loadMoreCompanies = vi.fn(() => companiesPending.promise);
    const loadMoreEvents = vi.fn(() => eventsPending.promise);
    const state = channel();
    state.companies = [company()];
    state.events = [event()];
    state.companyNextOffset = 50;
    state.eventNextOffset = 50;
    render(<FollowedCompaniesPage
      active
      actions={actions({ loadMoreCompanies, loadMoreEvents })}
      channel={state}
    />);
    expect(observerCallbacks).toHaveLength(2);
    const intersection = [{ isIntersecting: true }] as IntersectionObserverEntry[];
    observerCallbacks[0](intersection, {} as IntersectionObserver);
    observerCallbacks[0](intersection, {} as IntersectionObserver);
    observerCallbacks[1](intersection, {} as IntersectionObserver);
    observerCallbacks[1](intersection, {} as IntersectionObserver);
    expect(loadMoreCompanies).toHaveBeenCalledOnce();
    expect(loadMoreEvents).toHaveBeenCalledOnce();
    expect(within(screen.getByRole("region", { name: "已关注企业" }))
      .getByText("深圳市腾讯计算机系统有限公司")).toBeVisible();
    expect(within(screen.getByRole("region", { name: "企业变化事件" }))
      .getByRole("button", { name: /股东信息.*run-1/ })).toBeVisible();
    expect(screen.getAllByRole("button", { name: "加载更多" })).toHaveLength(2);

    await act(async () => {
      companiesPending.resolve();
      eventsPending.resolve();
    });
    fireEvent.click(screen.getAllByRole("button", { name: "加载更多" })[0]);
    expect(loadMoreCompanies).toHaveBeenCalledTimes(2);
  });

  it("retains existing rows across loading and maps list errors to stable copy", () => {
    const state = channel();
    state.companies = [company()];
    state.events = [event()];
    const view = render(<FollowedCompaniesPage active actions={actions()} channel={state} />);
    view.rerender(<FollowedCompaniesPage
      active
      actions={actions()}
      channel={{
        ...state,
        reads: {
          ...state.reads,
          companies: { status: "loading", failure: null },
          events: { status: "loading", failure: null },
        },
      }}
    />);
    expect(within(screen.getByRole("region", { name: "已关注企业" }))
      .getByText("深圳市腾讯计算机系统有限公司")).toBeVisible();
    expect(within(screen.getByRole("region", { name: "企业变化事件" }))
      .getByRole("button", { name: /股东信息.*run-1/ })).toBeVisible();

    view.rerender(<FollowedCompaniesPage
      active
      actions={actions()}
      channel={{
        ...state,
        reads: {
          ...state.reads,
          companies: { status: "error", failure: failure("raw_company_error") },
          events: { status: "error", failure: failure("raw_event_error") },
        },
      }}
    />);
    expect(screen.getByText("企业列表读取失败")).toBeVisible();
    expect(screen.getByText("企业事件读取失败")).toBeVisible();
    expect(screen.getByText("raw_raw_company_error")).not.toBeVisible();
    expect(screen.getByText("raw_raw_event_error")).not.toBeVisible();
  });

  it("does not auto-retry pagination errors but keeps explicit retries available", async () => {
    const loadMoreCompanies = vi.fn(async () => { throw new Error("company page failed"); });
    const loadMoreEvents = vi.fn(async () => { throw new Error("event page failed"); });
    const pageActions = actions({ loadMoreCompanies, loadMoreEvents });
    const state = channel();
    state.companies = [company()];
    state.events = [event()];
    state.companyNextOffset = 50;
    state.eventNextOffset = 50;
    const view = render(<FollowedCompaniesPage active actions={pageActions} channel={state} />);
    const intersection = [{ isIntersecting: true }] as IntersectionObserverEntry[];
    observerCallbacks[0](intersection, {} as IntersectionObserver);
    observerCallbacks[1](intersection, {} as IntersectionObserver);
    await waitFor(() => expect(loadMoreCompanies).toHaveBeenCalledOnce());
    await waitFor(() => expect(loadMoreEvents).toHaveBeenCalledOnce());

    view.rerender(<FollowedCompaniesPage
      active
      actions={pageActions}
      channel={{
        ...state,
        reads: {
          ...state.reads,
          companies: { status: "error", failure: failure("company_page_failed") },
          events: { status: "error", failure: failure("event_page_failed") },
        },
      }}
    />);
    observerCallbacks.slice(2).forEach((callback) => (
      callback(intersection, {} as IntersectionObserver)
    ));
    expect(loadMoreCompanies).toHaveBeenCalledOnce();
    expect(loadMoreEvents).toHaveBeenCalledOnce();

    fireEvent.click(within(screen.getByRole("region", { name: "已关注企业" }))
      .getByRole("button", { name: "加载更多" }));
    fireEvent.click(within(screen.getByRole("region", { name: "企业变化事件" }))
      .getByRole("button", { name: "加载更多" }));
    await waitFor(() => expect(loadMoreCompanies).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(loadMoreEvents).toHaveBeenCalledTimes(2));
  });

  it("does not misreport an error-only empty list as a normal empty state", () => {
    const state = channel();
    state.reads.companies = { status: "error", failure: failure("company_failed") };
    state.reads.events = { status: "error", failure: failure("events_failed") };
    render(<FollowedCompaniesPage active actions={actions()} channel={state} />);

    expect(screen.getByText("企业列表读取失败")).toBeVisible();
    expect(screen.getByText("企业事件读取失败")).toBeVisible();
    expect(screen.queryByText("还没有关注企业")).not.toBeInTheDocument();
    expect(screen.queryByText("暂无变化事件")).not.toBeInTheDocument();
  });
});

function failure(code: string): AppFailure {
  return {
    status: 503,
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
  };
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
