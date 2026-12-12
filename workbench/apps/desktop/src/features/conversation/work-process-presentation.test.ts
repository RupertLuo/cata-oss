// Boundary: Workbench Renderer verification for privacy-safe work-process projection; does not exercise Runtime or server behavior.

import { describe, expect, it } from "vitest";

import { presentWorkProcess } from "./work-process-presentation";

describe("presentWorkProcess", () => {
  it.each([
    { state: "streaming", activityStatus: undefined, expected: "正在运行" },
    { state: "completed", activityStatus: "failed", expected: "命令执行失败" },
    { state: "completed", activityStatus: "cancelled", expected: "命令已取消" },
    { state: "completed", activityStatus: "declined", expected: "命令未获批准" },
    { state: "unexpected", activityStatus: "mystery", expected: "命令状态未知" },
  ])("projects command status $expected without changing its authority", ({
    state,
    activityStatus,
    expected,
  }) => {
    const presentation = presentWorkProcess({
      items: [{
        id: `command-${expected}`,
        kind: "commandExecution",
        state: state as "streaming" | "completed",
        activityStatus,
        command: "python report.py",
      }],
      showReasoning: false,
      turnState: "inProgress",
    });

    expect(presentation.events[0]?.title).toBe(`${expected} python · report.py`);
  });

  it("presents authoritative PPT Pro commands as readable workflow stages", () => {
    const presentation = presentWorkProcess({
      items: [{
        id: "ppt-progress-1",
        kind: "commandExecution",
        state: "streaming",
        command: "python3 /skills/catalyst-ppt-pro/scripts/render/catalyst_ppt_engine.py author-page /task P08 freeze",
      }],
      showReasoning: false,
      turnState: "inProgress",
    });

    expect(presentation.current?.label).toContain("冻结页面候选");
    expect(presentation.events[0]?.title).toContain("冻结页面候选");
  });

  it("prefers the active tool event over narrative agent text", () => {
    const result = presentWorkProcess({
      items: [
        { id: "command-1", kind: "commandExecution", state: "streaming" },
        {
          id: "progress-1",
          kind: "agentMessage",
          state: "streaming",
          text: "我先确认安装器的文件占用。",
        },
      ],
      showReasoning: true,
      turnState: "inProgress",
    });

    expect(result.current).toEqual({
      label: "正在运行命令",
      source: "tool",
      status: "inProgress",
    });
  });

  it("uses an objective active tool label when public progress is absent", () => {
    const result = presentWorkProcess({
      items: [{ id: "command-1", kind: "commandExecution", state: "streaming" }],
      showReasoning: true,
      turnState: "inProgress",
    });

    expect(result.current).toEqual({
      label: "正在运行命令",
      source: "tool",
      status: "inProgress",
    });
  });

  it("separates completed history from the single active phase", () => {
    const result = presentWorkProcess({
      items: [
        { id: "reasoning-1", kind: "reasoning", state: "completed" },
        { id: "command-1", kind: "commandExecution", state: "completed" },
        { id: "command-2", kind: "commandExecution", state: "streaming" },
      ],
      showReasoning: false,
      turnState: "inProgress",
    });

    expect(result.historyEvents.every((event) => event.status !== "inProgress")).toBe(true);
    expect(result.current).toMatchObject({ source: "tool", status: "inProgress" });
    expect(result.completedCount).toBe(2);
  });

  it("does not claim an orphaned streaming item succeeded in a failed turn", () => {
    const result = presentWorkProcess({
      items: [{ id: "command-1", kind: "commandExecution", state: "streaming" }],
      showReasoning: false,
      turnState: "failed",
    });

    expect(result.events[0]?.status).toBe("failed");
    expect(result.failedCount).toBe(1);
  });

  it("keeps raw reasoning out of visible process details even when reasoning visibility is enabled", () => {
    const result = presentWorkProcess({
      items: [{
        id: "reasoning-1",
        kind: "reasoning",
        state: "streaming",
        reasoningSummary: ["内部摘要"],
        reasoningContent: ["完整内部推理"],
      }],
      showReasoning: true,
      turnState: "inProgress",
    });

    expect(result.current).toEqual({
      label: "正在思考",
      source: "fallback",
      status: "inProgress",
    });
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      category: "analysis",
      status: "inProgress",
      title: "正在思考",
      technicalItems: [],
    });
    expect(JSON.stringify(result)).not.toContain("内部摘要");
    expect(result.events[0].summaryLines).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("完整内部推理");
  });

  it("does not mistake provider reasoning summaries for user-facing progress", () => {
    const result = presentWorkProcess({
      items: [{
        id: "reasoning-qwen",
        kind: "reasoning",
        state: "streaming",
        reasoningSummary: ["  分析需求  ", "", "准备调用工具"],
      }],
      showReasoning: true,
      turnState: "inProgress",
    });

    expect(result.events[0]?.summaryLines).toEqual([]);
  });

  it("does not expose the Qwen summary when reasoning visibility is disabled", () => {
    const result = presentWorkProcess({
      items: [{
        id: "reasoning-qwen",
        kind: "reasoning",
        state: "completed",
        reasoningSummary: ["不应显示"],
      }],
      showReasoning: false,
      turnState: "completed",
    });

    expect(result.events[0]?.summaryLines).toEqual([]);
  });

  it("does not expose reasoning content when reasoning visibility is disabled", () => {
    const result = presentWorkProcess({
      items: [{
        id: "reasoning-1",
        kind: "reasoning",
        state: "completed",
        reasoningContent: ["不应显示的思考内容"],
      }],
      showReasoning: false,
      turnState: "completed",
    });

    expect(JSON.stringify(result)).not.toContain("不应显示的思考内容");
  });

  it("uses the active search query in the current activity", () => {
    const result = presentWorkProcess({
      items: [{
        id: "search-1",
        kind: "webSearch",
        state: "streaming",
        webSearchAction: "search",
        webSearchQueries: ["手机市场规模"],
      }],
      showReasoning: true,
      turnState: "inProgress",
    });

    expect(result.current).toEqual({
      label: "正在搜索「手机市场规模」",
      source: "tool",
      status: "inProgress",
    });
  });

  it("uses the executable name in the current command activity", () => {
    const result = presentWorkProcess({
      items: [{
        id: "command-1",
        kind: "commandExecution",
        state: "streaming",
        command: "python report.py --format docx",
      }],
      showReasoning: true,
      turnState: "inProgress",
    });

    expect(result.current?.label).toBe("正在运行 python · report.py --format docx");
  });

  it("uses the page host and find target in current search activity", () => {
    const opening = presentWorkProcess({
      items: [{
        id: "open-1",
        kind: "webSearch",
        state: "streaming",
        webSearchAction: "openPage",
        webSearchUrl: "https://www.idc.com/report/phone",
      }],
      showReasoning: true,
      turnState: "inProgress",
    });
    const finding = presentWorkProcess({
      items: [{
        id: "find-1",
        kind: "webSearch",
        state: "streaming",
        webSearchAction: "findInPage",
        webSearchPattern: "market share",
      }],
      showReasoning: true,
      turnState: "inProgress",
    });

    expect(opening.current?.label).toBe("正在查看 www.idc.com");
    expect(finding.current?.label).toBe("正在查找「market share」");
  });

  it("does not substitute narrative agent text for an authoritative activity event", () => {
    const text = "Generating a report";
    const result = presentWorkProcess({
      items: [{ id: "progress-1", kind: "agentMessage", state: "streaming", text }],
      showReasoning: true,
      turnState: "inProgress",
    });

    expect(result.current?.label).toBe("正在思考");
    expect(result.current?.label).not.toBe(text);
    expect(result.events).toEqual([]);
  });

  it("shows a concise command description on a single command disclosure", () => {
    const result = presentWorkProcess({
      items: [{
        id: "command-1",
        kind: "commandExecution",
        state: "completed",
        command: "python report.py --format docx",
        cwd: "/Users/private/workspace",
        output: "raw output",
      }],
      showReasoning: true,
      turnState: "completed",
    });

    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      title: "已运行 python · report.py --format docx",
      status: "completed",
    });
    expect(result.events[0].compactedEvents).toBeUndefined();
    expect(JSON.stringify(result.events[0].technicalItems)).toContain("raw output");
  });

  it("uses a structured command action before falling back to raw command text", () => {
    const result = presentWorkProcess({
      items: [{
        id: "command-1",
        kind: "commandExecution",
        state: "completed",
        command: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "Get-ChildItem D:\\tmp"',
        details: [{ label: "Action", value: "list files in D:\\tmp" }],
      }],
      showReasoning: true,
      turnState: "completed",
    });

    expect(result.events[0]?.title).toBe("已运行 PowerShell · 列出 D:\\tmp 文件");
  });

  it("collapses consecutive objective tool events into one expandable group", () => {
    const result = presentWorkProcess({
      items: [
        {
          id: "search-1",
          kind: "webSearch",
          state: "completed",
          webSearchAction: "search",
          webSearchQueries: ["Cata updater"],
        },
        { id: "command-1", kind: "commandExecution", state: "completed" },
        {
          id: "files-1",
          kind: "fileChange",
          state: "completed",
          fileChanges: [{ path: "C:\\private\\updater.ts", kind: "update", diff: "+fix" }],
        },
      ],
      showReasoning: true,
      turnState: "completed",
    });

    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      compactedCount: 3,
      title: "完成了 3 项工具操作",
      status: "completed",
    });
    expect(result.events[0].compactedEvents).toHaveLength(3);
    expect(result.expandable).toBe(true);
    expect(result.completedSummary).toBe("已完成 · 3 个操作");
  });

  it("reports interrupted work without claiming completion", () => {
    const result = presentWorkProcess({
      items: [{ id: "command-1", kind: "commandExecution", state: "streaming" }],
      showReasoning: true,
      turnState: "interrupted",
    });

    expect(result.current).toBeUndefined();
    expect(result.events[0].status).toBe("cancelled");
    expect(result.completedSummary).toBe("已取消 · 1 个操作");
  });

  it("does not expose a disclosure when there are no objective events", () => {
    const result = presentWorkProcess({
      items: [],
      showReasoning: true,
      turnState: "inProgress",
    });

    expect(result.expandable).toBe(false);
    expect(result.current?.label).toBe("正在思考");
  });

  it("keeps a completed thinking-only status inspectable without exposing provider text", () => {
    const result = presentWorkProcess({
      items: [{
        id: "reasoning-1",
        kind: "reasoning",
        state: "completed",
        reasoningSummary: ["PRIVATE_SUMMARY"],
        reasoningContent: ["PRIVATE_REASONING"],
      }],
      showReasoning: true,
      turnState: "completed",
    });

    expect(result.completedSummary).toBe("已完成");
    expect(result.expandable).toBe(true);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ title: "思考完成", category: "analysis" });
    expect(result.events[0].compactedEvents).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("PRIVATE_SUMMARY");
    expect(result.events[0].summaryLines).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_REASONING");
  });

  it("does not render raw Runtime error items in the work process", () => {
    const result = presentWorkProcess({
      items: [{
        id: "error-1",
        kind: "error",
        state: "completed",
        errorMessage: "private runtime detail",
      }],
      showReasoning: true,
      turnState: "failed",
    });

    expect(result.events).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("private runtime detail");
  });
});
