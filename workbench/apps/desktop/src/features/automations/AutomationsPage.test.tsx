import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AutomationDefinition, AutomationDraft, AutomationRun } from "../../local-backend/contracts";
import { AutomationsPage } from "./AutomationsPage";

const automationFailure = {
  status: 503,
  code: "automation_unavailable",
  message: "自动化功能暂时不可用。",
  action: "请重启 Cata；服务恢复后，刷新自动化并重试。",
  retryable: true,
  diagnostic: {
    source: "local-core" as const,
    rawCode: "AUTOMATION_DB_BUSY",
    rawMessage: "The Automation database is busy.",
    rawAction: null,
  },
};

afterEach(cleanup);

const definition: AutomationDefinition = {
  id: `automation_${"a".repeat(32)}`,
  revision: 2,
  paused: false,
  nextRunAtMs: Date.UTC(2030, 0, 1, 0, 0),
  createdAtMs: 1,
  updatedAtMs: 2,
  draft: {
    name: "晨间研究",
    workspace: "D:/work/research",
    prompt: "整理隔夜变化",
    model: { providerId: "deepseek", modelId: "deepseek-v4-pro" },
    permissionProfileId: ":read-only",
    privateSkills: ["evidence-draft"],
    timeoutSeconds: 600,
    overlapPolicy: "skip",
    maxConcurrency: 1,
    failurePolicy: { kind: "stop" },
    schedule: { kind: "cron", expression: "0 8 * * *", timezone: "Asia/Shanghai" },
  },
};

const run: AutomationRun = {
  id: `run_${"b".repeat(32)}`,
  automationId: definition.id,
  definitionRevision: 2,
  attempt: 1,
  state: "attentionRequired",
  scheduledForMs: 3,
  threadId: "thread-automation-1",
  turnId: "turn-1",
  errorCode: "approval_required",
  createdAtMs: 3,
  updatedAtMs: 4,
  completedAtMs: null,
};

function props() {
  return {
    definitions: { [definition.id]: definition },
    definitionsCapped: false,
    definitionsHasMore: false,
    defaultDraft: definition.draft,
    failure: null,
    mutationById: {},
    onBack: vi.fn(),
    onCancel: vi.fn(async () => run),
    onCreate: vi.fn(async (_draft: AutomationDraft) => definition),
    onDelete: vi.fn(async () => undefined),
    onLoadHistory: vi.fn(async () => [run]),
    onLoadMore: vi.fn(async () => []),
    onLoadMoreRuns: vi.fn(async () => []),
    onOpenThread: vi.fn(),
    onPause: vi.fn(async () => ({ ...definition, paused: true })),
    onRefresh: vi.fn(async () => [definition]),
    onResume: vi.fn(async () => definition),
    onRun: vi.fn(async () => run),
    onUpdate: vi.fn(async () => definition),
    order: [definition.id],
    refreshing: false,
    runsByDefinition: { [definition.id]: [run] },
    runsHasMoreByDefinition: {},
  };
}

function choose(label: string, option: string) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  const target = screen.getByRole("option", { name: option });
  fireEvent.pointerDown(target, { pointerType: "mouse" });
  fireEvent.click(target);
}

describe("AutomationsPage", () => {
  it("renders localized Automation unavailability without exposing diagnostics", () => {
    render(<AutomationsPage {...props()} failure={automationFailure} />);

    const alerts = screen.getAllByRole("alert", { hidden: true });
    const alert = alerts.find((element) =>
      element.getAttribute("data-error-code") === "automation_unavailable"
    )!;
    expect(alerts).toHaveLength(2);
    expect(alert).toHaveTextContent(automationFailure.message);
    expect(alert).toHaveTextContent(automationFailure.action);
    expect(alert).not.toHaveTextContent("AUTOMATION_DB_BUSY");
    expect(alert).not.toHaveTextContent("The Automation database is busy.");
    fireEvent.click(screen.getByRole("button", { name: "新建自动化" }));
    const dialog = screen.getByRole("dialog", { name: "新建自动化" });
    const dialogAlert = within(dialog).getByRole("alert");
    expect(screen.getAllByRole("alert")).toEqual([dialogAlert]);
    expect(dialogAlert).toHaveTextContent(automationFailure.message);
    expect(dialogAlert).toHaveTextContent(automationFailure.action);
    expect(dialogAlert).not.toHaveTextContent("AUTOMATION_DB_BUSY");
    expect(dialogAlert).not.toHaveTextContent("The Automation database is busy.");
  });

  it("shows pinned execution context, history, and opens the native conversation", () => {
    const input = props();
    render(<AutomationsPage {...input} />);

    expect(screen.getByRole("heading", { name: "自动化" })).toBeVisible();
    expect(screen.getByRole("button", { name: "晨间研究" })).toBeVisible();
    const details = screen.getByRole("region", { name: "晨间研究详情" });
    expect(within(details).getByText("D:/work/research")).toBeVisible();
    expect(within(details).getByText("deepseek / deepseek-v4-pro")).toBeVisible();
    expect(within(details).getByText("evidence-draft")).toBeVisible();
    expect(within(details).getAllByText("需要处理")).toHaveLength(2);

    fireEvent.click(within(details).getByRole("button", { name: "打开原对话" }));
    expect(input.onOpenThread).toHaveBeenCalledWith("thread-automation-1");
  });

  it("falls back when the selected definition is deleted from the authority projection", () => {
    const input = props();
    const view = render(<AutomationsPage {...input} />);
    expect(screen.getByRole("region", { name: "晨间研究详情" })).toBeVisible();

    view.rerender(<AutomationsPage
      {...input}
      definitions={{}}
      order={[]}
      runsByDefinition={{}}
    />);

    expect(screen.queryByRole("region", { name: "晨间研究详情" })).not.toBeInTheDocument();
    expect(screen.getByText("选择或创建一个自动化。")).toBeVisible();
  });

  it("loads older definitions and runs and can return to the latest page", () => {
    const input = props();
    render(<AutomationsPage
      {...input}
      definitionsCapped
      definitionsHasMore
      runsHasMoreByDefinition={{ [definition.id]: true }}
    />);

    fireEvent.click(screen.getByRole("button", { name: "加载更早" }));
    fireEvent.click(screen.getByRole("button", { name: "回到最新" }));
    fireEvent.click(screen.getByRole("button", { name: "加载更多运行" }));

    expect(input.onLoadMore).toHaveBeenCalledOnce();
    expect(input.onRefresh).toHaveBeenCalledOnce();
    expect(input.onLoadMoreRuns).toHaveBeenCalledWith(definition.id);
  });

  it("creates through an accessible editor and confirms side-effecting actions", async () => {
    const input = props();
    render(<AutomationsPage {...input} />);

    fireEvent.click(screen.getByRole("button", { name: "新建自动化" }));
    const dialog = screen.getByRole("dialog", { name: "新建自动化" });
    const nameInput = within(dialog).getByLabelText("名称");
    expect(nameInput).toHaveAttribute("data-catalyst-input");
    fireEvent.change(nameInput, { target: { value: "午间检查" } });
    const timeoutInput = within(dialog).getByRole("textbox", { name: "超时（秒）" });
    expect(timeoutInput).toHaveAttribute("data-catalyst-number-input");
    fireEvent.keyDown(timeoutInput, { key: "ArrowUp" });
    choose("权限 Profile", "工作区写入");
    choose("计划类型", "单次");
    choose("重叠策略", "排队");
    choose("失败策略", "安全重试");
    expect(within(dialog).getByText(/仅在确认尚未执行且错误可恢复时自动重试/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));
    await vi.waitFor(() => expect(input.onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "午间检查",
        timeoutSeconds: 601,
        permissionProfileId: ":workspace",
        overlapPolicy: "queue",
        failurePolicy: { kind: "retry", maxAttempts: 2, backoffSeconds: 30 },
        schedule: expect.objectContaining({ kind: "once" }),
      }),
    ));
    await vi.waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "新建自动化" })).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "立即运行" }));
    const runDialog = screen.getByRole("alertdialog", {
      name: "立即运行“晨间研究”？",
    });
    expect(input.onRun).not.toHaveBeenCalled();
    fireEvent.click(within(runDialog).getByRole("button", { name: "立即运行" }));
    await vi.waitFor(() => expect(input.onRun).toHaveBeenCalledWith(definition.id));

    fireEvent.click(screen.getByRole("button", { name: "删除自动化" }));
    const deleteDialog = screen.getByRole("alertdialog", {
      name: "删除自动化“晨间研究”？",
    });
    expect(input.onDelete).not.toHaveBeenCalled();
    fireEvent.click(within(deleteDialog).getByRole("button", { name: "取消" }));
    expect(input.onDelete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "删除自动化" }));
    fireEvent.click(within(screen.getByRole("alertdialog", {
      name: "删除自动化“晨间研究”？",
    })).getByRole("button", { name: "删除自动化" }));
    await vi.waitFor(() => expect(input.onDelete).toHaveBeenCalledWith(
      definition.id,
      definition.revision,
    ));
  });

  it("confirms cancellation against the captured run and automation", async () => {
    const input = props();
    const runningRun = { ...run, state: "running" as const };
    input.runsByDefinition = { [definition.id]: [runningRun] };
    render(<AutomationsPage {...input} />);

    fireEvent.click(screen.getByRole("button", { name: "取消运行" }));
    const dialog = screen.getByRole("alertdialog", { name: "取消本次运行？" });
    expect(input.onCancel).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消运行" }));

    await vi.waitFor(() => expect(input.onCancel).toHaveBeenCalledWith(
      runningRun.id,
      definition.id,
    ));
  });
});
