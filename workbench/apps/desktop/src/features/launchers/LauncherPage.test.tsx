// Boundary: Renderer tests for the Workbench QuickStart workflow and its native command delegation.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  CapabilityResource,
  PermissionMode,
  ReasoningEffort,
  SkillReference,
  ThreadStartOrigin,
  TurnAttachment,
} from "../../local-backend/contracts";
import type { ReadyModelSelection } from "../../state/workbench-store";
import type { DeliveryTemplateCatalog } from "../delivery-templates/DeliveryTemplatePicker";
import { LauncherPage } from "./LauncherPage";

afterEach(cleanup);

const attachment: TurnAttachment = {
  name: "行业资料.pdf",
  path: "/fixture/行业资料.pdf",
  kind: "file",
};

type LaunchHandler = (
  origin: ThreadStartOrigin,
  modelId: string,
  prompt: string,
  skills: SkillReference[],
  attachments: TurnAttachment[],
  reasoningEffort: ReasoningEffort,
  permissionMode: PermissionMode,
) => Promise<void>;

function renderLauncher({
  capabilities,
  deliveryTemplates,
  launch = vi.fn<LaunchHandler>(async () => undefined),
  prewarm = vi.fn(async () => undefined),
  pickAttachments = vi.fn(async () => [attachment]),
  models = [readyModel],
  selectedModelId = readyModel.modelId,
}: {
  capabilities: CapabilityResource[];
  deliveryTemplates?: DeliveryTemplateCatalog;
  launch?: LaunchHandler;
  prewarm?: (skills: SkillReference[]) => Promise<void>;
  pickAttachments?: () => Promise<TurnAttachment[]>;
  models?: ReadyModelSelection[];
  selectedModelId?: string | null;
}) {
  render(
    <LauncherPage
      capabilities={capabilities}
      deliveryTemplates={deliveryTemplates}
      models={models}
      onLaunch={launch}
      onModelChange={vi.fn()}
      onOpenProviderSettings={vi.fn()}
      onPickAttachments={pickAttachments}
      onPrewarm={prewarm}
      selectedModelId={selectedModelId}
    />,
  );
  return { launch, prewarm };
}

const readyModel: ReadyModelSelection = {
  modelId: "deepseek/deepseek-v4-pro",
  modelProvider: "catalyst",
  displayName: "DeepSeek V4 Pro",
  providerId: "deepseek",
  providerDisplayName: "DeepSeek",
};

describe("LauncherPage", () => {
  it("keeps Composer menus outside the scrollable launcher details", () => {
    renderLauncher({
      capabilities: [],
      models: [{
        modelId: "deepseek/deepseek-v4-pro",
        modelProvider: "catalyst",
        displayName: "DeepSeek V4 Pro",
        providerId: "deepseek",
        providerDisplayName: "DeepSeek",
      }],
      selectedModelId: "deepseek/deepseek-v4-pro",
    });

    const detail = screen.getByRole("heading", { name: "行业研究报告生成" })
      .closest<HTMLElement>(".launcher-detail");
    const scrollRegion = detail?.querySelector<HTMLElement>(
      ":scope > .launcher-detail-scroll",
    );
    const composer = screen.getByRole("button", { name: "当前模型：Pro" })
      .closest<HTMLElement>(".composer-stack");

    expect(scrollRegion).not.toBeNull();
    expect(scrollRegion).not.toContainElement(composer);
    expect(composer?.parentElement).toBe(detail);
  });

  it("uses the large stage cards to switch the visible launcher list", () => {
    renderLauncher({ capabilities: [] });

    expect(screen.getByText("一级市场投资机构工作台 · 4 个阶段，15 个启动事项"))
      .toBeVisible();
    const opportunityItems = screen.getByRole("complementary", {
      name: "机会研究与判断启动事项",
    });
    expect(opportunityItems).toHaveAttribute("data-item-count", "5");
    expect(within(opportunityItems).getByRole("button", { name: /行业研究报告生成/ }))
      .toBeVisible();
    expect(screen.queryByRole("button", { name: /可比公司定位与分析/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /2\..*估值与对标/ }));

    const valuationItems = screen.getByRole("complementary", {
      name: "估值与对标启动事项",
    });
    expect(valuationItems).toHaveAttribute("data-item-count", "3");
    expect(within(valuationItems).getByRole("button", { name: /可比公司定位与分析/ }))
      .toBeVisible();
    expect(screen.queryByRole("button", { name: /行业研究报告生成/ })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "可比公司定位与分析" })).toBeVisible();
  });

  it("connects the new launchers and guides company BP upload", () => {
    renderLauncher({
      capabilities: [
        { id: "company-research-report", version: "1.0.1", kind: "skill" },
        { id: "deep-report", version: "1.0.0", kind: "skill" },
        { id: "complex-structure-diagram", version: "1.0.0", kind: "skill" },
        { id: "finding-market-comparable-cases", version: "1.0.0", kind: "skill" },
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: /公司研究报告生成/ }));
    expect(screen.getByText(
      "建议上传企业 BP并补充公司名称、关注重点和报告用途；没有 BP 也可以直接描述公司结合公开资料开展研究。",
    )).toBeVisible();

    const opportunityItems = screen.getByRole("complementary", {
      name: "机会研究与判断启动事项",
    });
    expect(within(opportunityItems).getByRole("button", { name: /1\.3.*论文级报告生成/ }))
      .toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /3\..*尽调与投决/ }));
    const diligenceItems = screen.getByRole("complementary", { name: "尽调与投决启动事项" });
    const diligenceNames = within(diligenceItems).getAllByRole("button").map((button) => button.textContent);
    expect(diligenceItems).toHaveAttribute("data-item-count", "4");
    expect(diligenceNames[2]).toContain("股权结构图生成");
    expect(diligenceNames[3]).toContain("投资协议审阅");
    expect(within(diligenceItems).queryByRole("button", { name: /尽调报告/ }))
      .not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /4\..*投后跟踪/ }));
    const followupItems = screen.getByRole("complementary", { name: "投后跟踪启动事项" });
    expect(within(followupItems).getByRole("button", { name: /4\.3.*案例检索/ })).toBeVisible();
  });

  it("keeps the selected QuickStart title but removes its repeated detail summary", () => {
    renderLauncher({ capabilities: [] });

    const detailHeading = screen.getByRole("heading", { name: "行业研究报告生成" });
    const detailHeader = detailHeading.closest(".launcher-detail-header");
    expect(detailHeader).not.toBeNull();
    expect(detailHeader?.querySelector("p")).toBeNull();
  });

  it("removes QuickStart parameter helper summaries but keeps option descriptions", () => {
    renderLauncher({ capabilities: [] });

    expect(screen.queryByText("决定报告组织方式、篇幅和重点。")).not.toBeInTheDocument();
    expect(screen.queryByText("控制解释密度、术语处理和附件生成。")).not.toBeInTheDocument();
    expect(screen.queryByText("限定市场范围、数据口径和公司样本。")).not.toBeInTheDocument();
    expect(screen.getByText(/完整呈现产业结构、竞争格局、机会约束/)).toBeVisible();
  });

  it("builds QuickStart from local stages and keeps attachments native", async () => {
    const { launch, prewarm } = renderLauncher({
      capabilities: [{ id: "market-research-report", version: "1.0.11", kind: "skill" }],
    });

    expect(screen.queryByText("专业工作流已就绪")).not.toBeInTheDocument();
    await waitFor(() => expect(prewarm).toHaveBeenCalledWith([
      { id: "market-research-report", version: "1.0.11" },
    ]));
    await waitFor(() => expect(screen.queryByText("正在准备 Skill…")).not.toBeInTheDocument());
    expect(screen.queryByText("Skill 已就绪")).not.toBeInTheDocument();

    expect(screen.getByRole("button", { name: /1\..*机会研究与判断/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /2\..*估值与对标/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /3\..*尽调与投决/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /4\..*投后跟踪/ })).toBeVisible();

    fireEvent.click(screen.getByRole("radio", { name: /Alpha机会地图/ }));
    fireEvent.click(screen.getByRole("button", { name: "添加内容" }));
    expect(screen.queryByRole("menuitem", { name: "添加项目文件" }))
      .not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "添加文件" }));
    expect(await screen.findByText("行业资料.pdf")).toBeVisible();
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "分析人形机器人核心零部件" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(launch).toHaveBeenCalledWith(
      { type: "quickstart", launcherId: "industry-research-report" },
      readyModel.modelId,
      `启动信息（由 Workbench 提供）：
启动入口：行业研究报告生成
已选择 Skill：market-research-report

表单选择：
- 报告形态: Alpha机会地图
- 阅读用户背景: 专业读者
- 研究边界: 中国市场

用户原文：
分析人形机器人核心零部件`,
      [{ id: "market-research-report", version: "1.0.11" }],
      [attachment],
      "high",
      "fullAccess",
    ));
    expect(vi.mocked(launch).mock.calls[0]?.[1]).not.toContain("行业资料.pdf");
  });

  it("shows Post-investment Report as pending and cannot launch it", () => {
    const { launch } = renderLauncher({ capabilities: [] });

    fireEvent.click(screen.getByRole("button", { name: /4\..*投后跟踪/ }));
    expect(screen.getByRole("button", { name: /投后报告生成/ })).toBeDisabled();
    expect(screen.getByText("待接入")).toBeVisible();
    expect(launch).not.toHaveBeenCalled();
  });

  it("blocks launch when no ready model is available", () => {
    const { launch } = renderLauncher({
      capabilities: [{ id: "market-research-report", version: "1.0.11", kind: "skill" }],
      models: [],
      selectedModelId: null,
    });

    expect(screen.getByText("当前模型不可用，请先在设置中配置模型服务。")).toBeVisible();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("发送消息"), { target: { value: "不能发送" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(launch).not.toHaveBeenCalled();
  });

  it("blocks launch when the required Runtime Skill is missing", () => {
    renderLauncher({ capabilities: [] });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "技能暂不可用：market-research-report",
    );
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it("uses only User task for a parameterless ability", async () => {
    const { launch } = renderLauncher({
      capabilities: [{ id: "dd-meeting-prep", version: "1.0.0", kind: "skill" }],
    });

    fireEvent.click(screen.getByRole("button", { name: /3\..*尽调与投决/ }));
    fireEvent.click(screen.getByRole("button", { name: /管理层访谈提纲生成/ }));
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "准备创始人访谈" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(launch).toHaveBeenCalledWith(
      { type: "quickstart", launcherId: "management-interview-outline" },
      readyModel.modelId,
      `启动信息（由 Workbench 提供）：
启动入口：管理层访谈提纲生成
已选择 Skill：dd-meeting-prep

用户原文：
准备创始人访谈`,
      [{ id: "dd-meeting-prep", version: "1.0.0" }],
      [],
      "high",
      "fullAccess",
    ));
  });

  it("restores the Composer draft when launch fails", async () => {
    const launch = vi.fn(async () => { throw new Error("failed"); });
    renderLauncher({
      capabilities: [{ id: "market-research-report", version: "1.0.11", kind: "skill" }],
      launch,
    });
    const input = screen.getByLabelText("发送消息");
    fireEvent.change(input, { target: { value: "保留这段任务" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(input).toHaveValue("保留这段任务"));
  });
});

it("uses the shared template picker and preserves a local template in the launched task", async () => {
  const wordTemplate: TurnAttachment = { name: "report-template.docx", path: "/fixture/report-template.docx", kind: "file" };
  const { launch } = renderLauncher({
    capabilities: [{ id: "market-research-report", version: "1.0.11", kind: "skill" }],
    deliveryTemplates: { listPptTemplates: async () => [] },
    pickAttachments: async () => [wordTemplate],
  });
  await waitFor(() => expect(screen.getByRole("button", { name: "模板" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "模板" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Word" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Word" }));
  fireEvent.click(screen.getByRole("button", { name: "选择本地 DOCX 模板" }));
  await screen.findByText(wordTemplate.name);
  expect(launch).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("发送消息"), { target: { value: "按模板撰写这份研究报告" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(launch).toHaveBeenCalledOnce());
  const [origin, , prompt, , attachments] = vi.mocked(launch).mock.calls[0];
  expect(origin).toEqual({ type: "quickstart", launcherId: "industry-research-report" });
  expect(prompt).toContain("交付模板：Word");
  expect(prompt).toContain("report-template.docx");
  expect(prompt).toContain("按模板撰写这份研究报告");
  expect(attachments).toEqual([wordTemplate]);
});

it("carries the catalog PPT template identity into QuickStart without generating on selection", async () => {
  const sourceSha256 = "b".repeat(64);
  const { launch } = renderLauncher({
    capabilities: [{ id: "market-research-report", version: "1.0.11", kind: "skill" }],
    deliveryTemplates: { listPptTemplates: async () => [{ id: "personal-report", kind: "personal", displayName: "投研汇报", sourceSha256, sizeBytes: 42, status: "ready", availableRoles: ["cover", "body"] }] },
  });
  fireEvent.click(screen.getByRole("button", { name: "模板" }));
  fireEvent.click(await screen.findByRole("button", { name: "选择模板 投研汇报" }));
  expect(launch).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("发送消息"), { target: { value: "完成研究后按选定模板生成演示文稿" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(launch).toHaveBeenCalledOnce());
  expect(vi.mocked(launch).mock.calls[0][2]).toContain('templateId="personal-report"');
  expect(vi.mocked(launch).mock.calls[0][2]).toContain(sourceSha256);
});
