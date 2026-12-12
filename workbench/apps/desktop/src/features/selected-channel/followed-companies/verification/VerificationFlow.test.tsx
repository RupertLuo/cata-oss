import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  COMPANY_MODULES,
  type CompanyDetailResource,
  type CompanyUpdateStatusResource,
} from "../../../../local-backend/selected-channel/followed-companies/contracts";
import { initialFollowedCompaniesState } from "../../../../state/selected-channel/followed-companies/state";
import type { FollowedCompaniesActions } from "../../../../state/selected-channel/followed-companies/binding";
import { FollowedCompaniesPage } from "../FollowedCompaniesPage";

const CODE = "91310000677833266F";
let show: ReturnType<typeof vi.fn>;

class ResizeObserverStub {
  observe = vi.fn();
  disconnect = vi.fn();
  constructor(_callback: ResizeObserverCallback) {}
}

beforeEach(() => {
  show = vi.fn(async () => ({ ready: true, handle: "opaque-surface-handle-1" }));
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.stubGlobal("catalystDesktop", {
    qccBrowserSurface: {
      show,
      resize: vi.fn(async () => ({ ready: true })),
      hide: vi.fn(async () => ({ ready: true })),
      setZoom: vi.fn(async () => ({ ready: true })),
    },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 52, width: 800, height: 600,
    top: 52, right: 800, bottom: 652, left: 0,
    toJSON: () => ({}),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function waitingStatus(): CompanyUpdateStatusResource {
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
  };
}

function runningStatus(): CompanyUpdateStatusResource {
  return { ...waitingStatus(), status: "running", errorCode: null };
}

function actions(overrides: Partial<FollowedCompaniesActions> = {}): FollowedCompaniesActions {
  return {
    checkLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
    confirm: vi.fn(),
    finishLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
    load: vi.fn(),
    loadCompany: vi.fn(),
    loadModuleRows: vi.fn(),
    loadMoreCompanies: vi.fn(),
    loadMoreEvents: vi.fn(),
    prepareLogin: vi.fn(async () => ({ status: "loggedOut" as const })),
    resumeUpdate: vi.fn(async () => waitingStatus()),
    search: vi.fn(async () => ({ searchSessionId: "search", groups: [] })),
    startUpdate: vi.fn(),
    stopUpdate: vi.fn(),
    unfollow: vi.fn(),
    ...overrides,
  };
}

function waitingState() {
  const state = initialFollowedCompaniesState();
  state.loginStatus = "loggedIn";
  state.updateStatus = waitingStatus();
  return state;
}

describe("followed company verification recovery", () => {
  it("uses one processing entry and resumes only through the current update command", async () => {
    const resumeUpdate = vi.fn()
      .mockResolvedValueOnce(waitingStatus())
      .mockResolvedValueOnce(runningStatus());
    const pageActions = actions({ resumeUpdate });
    const state = waitingState();
    const view = render(<FollowedCompaniesPage active actions={pageActions} channel={state} />);

    expect(screen.getAllByText("企查查页面需要处理，企业更新已暂停。")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "打开企查查处理" }));
    expect(screen.getByRole("region", { name: "企查查处理页面" })).toBeVisible();
    await waitFor(() => expect(show).toHaveBeenCalledOnce());
    expect(pageActions.prepareLogin).not.toHaveBeenCalled();
    expect(pageActions.finishLogin).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "处理完成" }));
    expect(await screen.findByRole("status")).toHaveTextContent("尚未检测到可继续状态");
    expect(screen.getByRole("region", { name: "企查查处理页面" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "处理完成" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "企查查处理页面" }))
      .not.toBeInTheDocument());

    view.rerender(<FollowedCompaniesPage
      active
      actions={pageActions}
      channel={{ ...state, updateStatus: runningStatus() }}
    />);
    expect(screen.queryByText("企查查页面需要处理，企业更新已暂停。"))
      .not.toBeInTheDocument();
    expect(resumeUpdate).toHaveBeenNthCalledWith(1, "run-1");
    expect(resumeUpdate).toHaveBeenNthCalledWith(2, "run-1");
  });

  it("returns from processing to the same embedded detail mode without clearing waiting", () => {
    const state = waitingState();
    state.companies = [companyDetail().company];
    const pageActions = actions();
    const view = render(<FollowedCompaniesPage active actions={pageActions} channel={state} />);
    fireEvent.click(screen.getByRole("button", { name: "查看详情 企业" }));
    const detail = companyDetail();
    view.rerender(<FollowedCompaniesPage
      active
      actions={pageActions}
      channel={{ ...state, selectedCreditCode: CODE, selectedCompany: detail }}
    />);

    expect(screen.getByRole("region", { name: "企业详情" })).toBeVisible();
    expect(screen.getAllByText("企查查页面需要处理，企业更新已暂停。")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "打开企查查处理" }));
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    expect(screen.getByRole("region", { name: "企业详情" })).toBeVisible();
    expect(screen.getAllByText("企查查页面需要处理，企业更新已暂停。")).toHaveLength(1);
  });
});

function companyDetail(): CompanyDetailResource {
  return {
    company: {
      unifiedSocialCreditCode: CODE,
      name: "企业",
      status: "存续",
      followed: true,
      followedAtMs: 1,
      unfollowedAtMs: null,
      updatedAtMs: 2,
    },
    latestUpdateState: "partial",
    latestUpdateErrorCode: null,
    modules: COMPANY_MODULES.map((module) => ({
      module,
      resultKind: "empty",
      lastSuccessAtMs: 1,
      latestRunState: "succeeded",
      latestRunResultKind: "empty",
      latestRunFinishedAtMs: 1,
      latestRunErrorCode: null,
      directRows: [],
    })),
  };
}
