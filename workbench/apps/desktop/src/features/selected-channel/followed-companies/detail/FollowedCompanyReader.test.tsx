import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COMPANY_MODULES,
  type CompanyDetailResource,
  type CompanyModule,
  type CompanyModuleDetailResource,
  type ModuleRowResource,
} from "../../../../local-backend/selected-channel/followed-companies/contracts";
import { initialFollowedCompaniesReads } from "../../../../state/selected-channel/followed-companies/state";
import { FollowedCompanyReader } from "./FollowedCompanyReader";

const CODE = "91310000677833266F";

afterEach(cleanup);

function moduleDetail(
  module: CompanyModule,
  overrides: Partial<CompanyModuleDetailResource> = {},
): CompanyModuleDetailResource {
  return {
    module,
    resultKind: "ready",
    lastSuccessAtMs: 1_784_116_800_000,
    latestRunState: "succeeded",
    latestRunResultKind: "ready",
    latestRunFinishedAtMs: 1_784_116_800_000,
    latestRunErrorCode: null,
    directRows: [],
    ...overrides,
  };
}

function detail(
  overrides: Partial<Record<CompanyModule, Partial<CompanyModuleDetailResource>>> = {},
): CompanyDetailResource {
  return {
    company: {
      unifiedSocialCreditCode: CODE,
      name: "支付宝（中国）网络技术有限公司",
      status: "存续",
      followed: true,
      followedAtMs: 1,
      unfollowedAtMs: null,
      updatedAtMs: 2,
    },
    latestUpdateState: "partial",
    latestUpdateErrorCode: null,
    modules: COMPANY_MODULES.map((module) => moduleDetail(module, overrides[module])),
  };
}

function row(rowId: string, fields: ModuleRowResource["fields"]): ModuleRowResource {
  return { rowId, fields };
}

function props(overrides: Partial<Parameters<typeof FollowedCompanyReader>[0]> = {}) {
  return {
    creditCode: CODE,
    detail: detail({
      overview: {
        directRows: [row("overview", [
          { key: "name", label: "企业名称", value: "支付宝（中国）网络技术有限公司" },
          { key: "introduction", label: "简介", value: "完整简介".repeat(70) },
        ])],
      },
    }),
    detailRead: { status: "ready", failure: null } as const,
    loadModuleRows: vi.fn(async () => undefined),
    moduleNextOffsets: {},
    moduleReads: initialFollowedCompaniesReads().moduleRows,
    moduleRows: {},
    onBack: vi.fn(),
    selectedCreditCode: CODE,
    ...overrides,
  };
}

describe("FollowedCompanyReader", () => {
  it("renders a non-modal one-module reader with only back and name in its sticky toolbar", () => {
    const onBack = vi.fn();
    render(<FollowedCompanyReader {...props({ onBack })} />);

    const reader = screen.getByRole("region", { name: "企业详情" });
    expect(screen.queryByRole("dialog", { name: "企业详情" })).not.toBeInTheDocument();
    const toolbar = within(reader).getByRole("toolbar", { name: "企业详情工具栏" });
    expect(within(toolbar).getByRole("button", { name: "返回企业列表" })).toBeVisible();
    expect(within(toolbar).getByRole("heading", {
      name: "支付宝（中国）网络技术有限公司",
    })).toBeVisible();
    expect(within(toolbar).queryByText(CODE)).not.toBeInTheDocument();
    expect(within(reader).getAllByRole("tab")).toHaveLength(11);
    const overview = within(reader).getByRole("tabpanel", { name: "企业概览" });
    expect(overview).toBeVisible();
    expect(within(overview).queryByRole("table", { name: "企业概览数据" }))
      .not.toBeInTheDocument();
    expect(within(overview).getByText(CODE)).toBeVisible();

    expect(within(overview).getByRole("button", { name: "展开全文" })).toBeVisible();
    fireEvent.click(within(overview).getByRole("button", { name: "展开全文" }));
    expect(within(overview).getByRole("button", { name: "收起" })).toBeVisible();
    fireEvent.click(within(toolbar).getByRole("button", { name: "返回企业列表" }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("loads a table category once, preserves API order, and keeps horizontal overflow local", () => {
    const loadModuleRows = vi.fn(async () => undefined);
    const view = render(<FollowedCompanyReader {...props({ loadModuleRows })} />);

    fireEvent.click(screen.getByRole("tab", { name: "股东信息" }));
    expect(loadModuleRows).toHaveBeenCalledWith(CODE, "shareholders", false);
    view.rerender(<FollowedCompanyReader {...props({
      loadModuleRows,
      moduleRows: {
        shareholders: [
          row("two", [{ key: "sequence", label: "序号", value: "2" }]),
          row("twenty", [{ key: "sequence", label: "序号", value: "20" }]),
        ],
      },
    })} />);

    const panel = screen.getByRole("tabpanel", { name: "股东信息" });
    const table = within(panel).getByRole("table", { name: "股东信息数据" });
    expect(table.parentElement).toHaveClass("followed-company-table-scroll");
    expect(within(table).getAllByRole("cell").map((cell) => cell.textContent))
      .toEqual(["2", "20"]);
    fireEvent.click(screen.getByRole("tab", { name: "企业概览" }));
    fireEvent.click(screen.getByRole("tab", { name: "股东信息" }));
    expect(loadModuleRows).toHaveBeenCalledOnce();
  });

  it("renders structured actual-controller rows without a frontend data request", () => {
    const loadModuleRows = vi.fn(async () => undefined);
    render(<FollowedCompanyReader {...props({
      loadModuleRows,
      detail: detail({
        actualController: {
          directRows: [row("controller", [
            { key: "name", label: "实际控制人", value: "赵越" },
            { key: "relatedCompaniesCount", label: "关联企业数", value: "19" },
            { key: "directShareholdingRatio", label: "直接持股比例", value: "15.43%" },
            { key: "totalShareholdingRatio", label: "总持股比例", value: "29.2504%" },
            { key: "votingRightsRatio", label: "表决权比例", value: "47.85%" },
          ])],
        },
      }),
    })} />);

    fireEvent.click(screen.getByRole("tab", { name: "实际控制人" }));

    const panel = screen.getByRole("tabpanel", { name: "实际控制人" });
    const table = within(panel).getByRole("table", { name: "实际控制人数据" });
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent))
      .toEqual(["实际控制人", "关联企业数", "直接持股比例", "总持股比例", "表决权比例"]);
    expect(within(table).getAllByRole("cell").map((cell) => cell.textContent))
      .toEqual(["赵越", "19", "15.43%", "29.2504%", "47.85%"]);
    expect(loadModuleRows).not.toHaveBeenCalled();
  });

  it("distinguishes unavailable, failed and empty category results", () => {
    render(<FollowedCompanyReader {...props({
      detail: detail({
        shareholders: { resultKind: "unavailable", lastSuccessAtMs: null },
        keyPersonnel: { resultKind: "failed", lastSuccessAtMs: null },
        outwardInvestments: { resultKind: "empty" },
      }),
      moduleRows: { shareholders: [], keyPersonnel: [], outwardInvestments: [] },
    })} />);

    fireEvent.click(screen.getByRole("tab", { name: "股东信息" }));
    expect(screen.getByRole("tabpanel", { name: "股东信息" }))
      .toHaveTextContent("本分类暂时不可用");
    fireEvent.click(screen.getByRole("tab", { name: "主要人员" }));
    expect(screen.getByRole("tabpanel", { name: "主要人员" }))
      .toHaveTextContent("本分类采集失败");
    fireEvent.click(screen.getByRole("tab", { name: "对外投资" }));
    expect(screen.getByRole("tabpanel", { name: "对外投资" }))
      .toHaveTextContent("本分类暂无数据");
  });

  it("renders an identical company and active-module failure snapshot only once", () => {
    const failure = {
      status: null, code: "module_failed", message: "采集失败。", action: "稍后重试。",
      retryable: null, diagnostic: { source: "local-core" as const, rawCode: "QCC_500",
        rawMessage: "upstream failed", rawAction: null }, occurredAtMs: 42,
    };
    render(<FollowedCompanyReader {...props({
      detail: {
        ...detail({ overview: { latestRunErrorCode: "module_failed", latestRunFailure: failure } }),
        latestUpdateErrorCode: "module_failed",
        latestUpdateFailure: failure,
      },
    })} />);

    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("keeps same-code failures when their source or occurrence time differs", () => {
    const companyFailure = {
      status: null, code: "module_failed", message: "采集失败。", action: "稍后重试。",
      retryable: null, diagnostic: { source: "local-core" as const, rawCode: null,
        rawMessage: null, rawAction: null }, occurredAtMs: 42,
    };
    const moduleFailure = {
      ...companyFailure,
      diagnostic: { ...companyFailure.diagnostic, source: "runtime" as const },
      occurredAtMs: 43,
    };
    render(<FollowedCompanyReader {...props({
      detail: {
        ...detail({ overview: { latestRunErrorCode: "module_failed", latestRunFailure: moduleFailure } }),
        latestUpdateErrorCode: "module_failed",
        latestUpdateFailure: companyFailure,
      },
    })} />);

    expect(screen.getAllByRole("alert")).toHaveLength(2);
  });
});
