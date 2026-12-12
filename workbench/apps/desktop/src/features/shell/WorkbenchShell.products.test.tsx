// Core regression: product entry and current typed action payloads.
// Fixture owner/isolation: this file owns state/DOM; shellBindings creates typed action stubs per call.
// Trigger: this component, consumed binding or shared Shell fixture changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/shell/WorkbenchShell.products.test.tsx
// Does not prove production binding subscriptions, Backend authority or real Desktop geometry.

import { WorkbenchShell } from "./WorkbenchShell";
// Boundary: Renderer integration tests for Workbench shell orchestration.

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppFailure } from "../../local-backend/app-failure";
import type {
  MeetingDetailResource,
  MeetingSummaryResource,
} from "../../local-backend/meeting";
import { initialWorkbenchState } from "../../state/workbench-store";
import type { ResearchRepositoryFeatureBinding } from "../research-repository/ResearchRepositoryFeature";
import {
  shellBindings,
  MeetingFeature,
  meetingBinding,
  meetingLoader,
  readyModelState,
  researchRepositoryLoader,
  selectedChannelBinding,
  selectedChannelConversation,
  selectedChannelLoader,
} from "./WorkbenchShell.test-fixtures";

function shellFailure(code: string): AppFailure {
  return {
    status: null,
    code,
    message: `${code} message`,
    action: null,
    retryable: null,
    diagnostic: null,
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WorkbenchShell products", () => {
  it("opens help from the rail and navigates to subscriptions repeatedly without starting AI work", async () => {
    const send = vi.fn();
    const selectedChannel = selectedChannelBinding();
    render(<WorkbenchShell
      {...shellBindings({ ...initialWorkbenchState(), ...readyModelState, rootState: "ready" }, true, { conversation: { send } })}
      selectedChannel={selectedChannel}
      selectedChannelConversation={selectedChannelConversation()}
      loadSelectedChannelFeature={selectedChannelLoader}
    />);
    fireEvent.click(screen.getByRole("button", { name: "使用指引" }));
    fireEvent.click(screen.getByRole("button", { name: "订阅与推荐" }));
    fireEvent.click(screen.getByRole("button", { name: "选择公众号" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "微信公众号" })).toHaveAttribute("aria-selected", "true"));
    fireEvent.click(screen.getByRole("tab", { name: "行业信息" }));
    fireEvent.click(screen.getByRole("button", { name: "使用指引" }));
    fireEvent.click(screen.getByRole("button", { name: "订阅与推荐" }));
    fireEvent.click(screen.getByRole("button", { name: "选择公众号" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "微信公众号" })).toHaveAttribute("aria-selected", "true"));
    fireEvent.click(screen.getByRole("button", { name: "首页" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "为你推荐" })).toHaveAttribute("aria-selected", "true"));
    fireEvent.click(await screen.findByRole("button", { name: "不知道从哪开始？查看使用指引" }));
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "订阅与推荐" })).toHaveAttribute("aria-current", "step");
    expect(send).not.toHaveBeenCalled();
  });

  it("opens PPT from help while retaining the conversation draft and awaiting user submission", async () => {
    const send = vi.fn();
    const startConversation = vi.fn();
    render(<WorkbenchShell {...shellBindings(pptProReadyState(), true, {
      conversation: { send }, pptPro: { listTemplates: vi.fn(async () => []), startConversation },
    })} draftThread />);
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: "正在编辑的草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "使用指引" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "PPT Pro" }));
    fireEvent.click(screen.getByRole("button", { name: "打开 PPT Pro" }));
    expect(await screen.findByRole("heading", { name: "从哪里开始？" })).toBeVisible();
    expect(composer).toHaveValue("正在编辑的草稿");
    expect(send).not.toHaveBeenCalled();
    expect(startConversation).not.toHaveBeenCalled();
  });

  it.each(["制作 PPT", "试试制作 PPT"])("opens PPT Pro from the welcome %s entry without sending a conversation", async (entry) => {
    const send = vi.fn(async () => undefined);
    const startConversation = vi.fn(async () => undefined);
    render(<WorkbenchShell {...shellBindings(pptProReadyState(), true, {
      pptPro: { listTemplates: vi.fn(async () => []), startConversation },
      conversation: { send },
    })} draftThread />);
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: "保留我正在编辑的任务" } });
    if (entry === "试试制作 PPT") fireEvent.click(screen.getByRole("button", { name: "查看演示创作" }));
    fireEvent.click(screen.getByRole("button", { name: entry }));
    expect(await screen.findByRole("heading", { name: "从哪里开始？" })).toBeVisible();
    expect(send).not.toHaveBeenCalled();
    expect(startConversation).not.toHaveBeenCalled();
    expect(composer).toHaveValue("保留我正在编辑的任务");
  });

  // Submitting the intake form used to hold the panel until the whole start round-trip returned —
  // preparing the input, resolving the Skill against the capability catalog, prewarming it and
  // submitting the first turn — so the button read as unresponsive for the entire wait. The
  // quickstart launcher had already moved to entering the conversation first and reverting on
  // failure; these two cover the same contract for PPT Pro.
  const submitPptProIntake = async (
    onStartPptProConversation: () => Promise<void>,
  ) => {
    render(
      <WorkbenchShell
        {...shellBindings(pptProReadyState(), false, {
          pptPro: {
            listTemplates: vi.fn(async () => []),
            startConversation: onStartPptProConversation,
          },
          conversation: { prewarm: vi.fn(async () => undefined) },
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "打开PPT Pro" }));
    expect(
      await screen.findByRole("heading", { name: "从哪里开始？" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/ }));
    expect(
      await screen.findByRole("heading", { name: "PPT需求定义面板" }),
    ).toBeVisible();
    expect(screen.queryByText("PPT Pro 当前不可用")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "投委会汇报材料" }));
    fireEvent.change(screen.getByLabelText("其他要求"), {
      target: { value: "突出投资结论" },
    });
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
  };

  const pptProPanel = () =>
    screen.queryByRole("heading", { name: "PPT需求定义面板" });

  it.each([
    ["history_message_not_found", "所选历史消息已不存在，请刷新后重试。"],
    ["history_message_ambiguous", "无法安全定位所选历史消息，请刷新后重试。"],
    ["history_message_invalid", "该历史消息无法重新执行。"],
    ["history_turn_in_progress", "请等待当前任务结束后再创建历史副本。"],
  ])("renders safe historical preflight copy for %s", (errorCode, message) => {
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            failure: shellFailure(errorCode),
            rootState: "ready",
          },
          false,
          {},
        )}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(message);
  });

  it("keeps PPT Pro intake mounted until Local Backend accepts the conversation", async () => {
    let finishStart!: () => void;
    const startPending = new Promise<void>((resolve) => {
      finishStart = resolve;
    });
    const onStartPptProConversation = vi.fn(() => startPending);

    await submitPptProIntake(onStartPptProConversation);

    await waitFor(() =>
      expect(onStartPptProConversation).toHaveBeenCalledOnce(),
    );
    expect(pptProPanel()).toBeInTheDocument();
    finishStart();
    await waitFor(() => expect(pptProPanel()).not.toBeInTheDocument());
  });

  it("preserves the PPT Pro panel and draft when the start fails", async () => {
    let failStart!: (reason: Error) => void;
    const startPending = new Promise<void>((_resolve, reject) => {
      failStart = reject;
    });
    const onStartPptProConversation = vi.fn(() => startPending);

    await submitPptProIntake(onStartPptProConversation);

    expect(pptProPanel()).toBeInTheDocument();
    failStart(new Error("ppt_pro_start_failed"));

    expect(
      await screen.findByRole("heading", { name: "PPT需求定义面板" }),
    ).toBeVisible();
  });

  it("uses authoritative PPT Pro thread source to show its model picker and lock Skills", () => {
    const thread = pptProThread("thread-ppt");
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...pptProReadyState(),
            activeThreadId: thread.id,
            threadOrder: [thread.id],
            threads: { [thread.id]: thread },
          },
          false,
          {
            pptPro: { listTemplates: vi.fn(async () => []) },
            conversation: { prewarm: vi.fn(async () => undefined) },
          },
        )}
      />,
    );

    expect(screen.getByText("PPT Pro 首条需求保持可见")).toBeVisible();
    expect(screen.getByLabelText("固定技能：PPT Pro")).toBeVisible();
    expect(screen.getByLabelText("发送消息")).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: /^技能(?:，|$)/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /当前模型/ }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /思考深度/ })).toBeVisible();
  });

  it("offers two reasoning depths for a PPT Pro conversation", () => {
    // The ordinary picker withholds the reserved model; the PPT Pro binding resolves
    // it through the feature-only path and must preserve Core's persisted High effort.
    const thread = pptProThread("thread-ppt");
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...pptProReadyState(),
            activeThreadId: thread.id,
            threadOrder: [thread.id],
            threads: { [thread.id]: thread },
          },
          false,
          {
            pptPro: { listTemplates: vi.fn(async () => []) },
            conversation: { prewarm: vi.fn(async () => undefined) },
          },
        )}
      />,
    );

    expect(screen.getByLabelText("发送消息")).toBeEnabled();
    const depth = screen.getByRole("button", { name: "思考深度：高" });
    expect(depth).toBeEnabled();
    fireEvent.click(depth);
    expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["高", "最高"]);
  });

  it("offers only the published model to an ordinary conversation", () => {
    const thread = pptProThread("thread-ordinary");
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...pptProReadyState(),
            activeThreadId: thread.id,
            threadOrder: [thread.id],
            threads: {
              [thread.id]: {
                ...thread,
                threadSource: undefined,
                model: "qwen/qwen3.8-flash",
              },
            },
          },
          false,
          { conversation: { prewarm: vi.fn(async () => undefined) } },
        )}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "当前模型：多模态 Pro" }),
    );
    expect(
      screen.getAllByRole("menuitemradio").map((item) => item.textContent),
    ).toEqual(["多模态 Pro高性价比多模态"]);
    // The reserved model is never on offer, whatever the account can reach.
    expect(
      screen.queryByRole("menuitemradio", { name: /GPT-5\.6 Sol/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /思考深度/ })).toBeEnabled();
  });

  it("shows only a compact meeting status outside Meeting and returns to the live page", async () => {
    const meeting = meetingBinding();
    const activeLive = {
      activeJob: null,
      createdAtMs: 1_000,
      endedAtMs: null,
      kind: "offlineLive" as const,
      lifecycle: "active" as const,
      live: {
        sessionId: "session-recording",
        errorCode: null,
        retryable: false,
        state: "recording" as const,
        draftTranscriptState: "pending" as const,
        draftTranscriptError: null,
      },
      meetingId: "a".repeat(32),
      minuteVersions: [],
      recordingCount: 0,
      recordings: [],
      segments: [],
      sourceCount: 0,
      sources: [],
      sourcesConfirmed: false,
      sourcesFrozen: false,
      title: "正在录制的会议",
      transcript: null,
      updatedAtMs: 2_000,
      workflow: {
        primary: "recording",
        errorCode: null,
        blocksNewLive: true,
        allowedActions: ["rename", "pauseLive", "stopLive"],
      },
    } satisfies MeetingSummaryResource & MeetingDetailResource;
    meeting.state = {
      ...meeting.state,
      list: [activeLive],
      selected: activeLive,
      selectedId: activeLive.meetingId,
    };
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
            meetingTranscription: {
              ...initialWorkbenchState().meetingTranscription,
              sessionId: "meeting-1",
              source: "offlineLive",
              state: "recording",
            },
          },
          false,
          { conversation: { launch: vi.fn(async () => undefined) } },
        )}
        loadMeetingFeature={meetingLoader}
        meeting={meeting}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "停止并生成逐字稿" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "返回会议：会议正在录制" }),
    );

    expect(
      await screen.findByRole("region", { name: "现场会议" }),
    ).toBeVisible();
    expect(
      screen.getByRole("status", { name: "会议录制状态" }),
    ).toHaveTextContent("会议正在录制");
    expect(
      screen.queryByRole("button", { name: "返回会议：会议正在录制" }),
    ).not.toBeInTheDocument();
  });

  it("opens Workbench-owned launchers without the Runtime launcher catalog", async () => {
    const onLaunch = vi.fn(async () => undefined);
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            capabilities: [
              {
                id: "market-research-report",
                version: "1.0.11",
                kind: "skill",
              },
            ],
            rootState: "ready",
          },
          false,
          {
            conversation: {
              launch: onLaunch,
              prewarm: vi.fn(async () => undefined),
            },
          },
        )}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "打开快速启动" }));
    expect(
      screen.getByRole("heading", { name: "工作快速启动台" }),
    ).toBeVisible();
    const launcherInput = screen
      .getAllByLabelText("发送消息")
      .find((element) => !element.hasAttribute("disabled"));
    expect(launcherInput).toBeDefined();
    fireEvent.change(launcherInput!, {
      target: { value: "分析人形机器人" },
    });
    const launcherSend = screen
      .getAllByRole("button", { name: "发送" })
      .find((element) => !element.hasAttribute("disabled"));
    expect(launcherSend).toBeDefined();
    fireEvent.click(launcherSend!);

    await waitFor(() =>
      expect(onLaunch).toHaveBeenCalledWith(
        { type: "quickstart", launcherId: "industry-research-report" },
        expect.objectContaining({
          prompt: expect.stringContaining("用户原文：\n分析人形机器人"),
          skills: [{ id: "market-research-report", version: "1.0.11" }],
          attachments: [],
          reasoningEffort: "high",
          permissionMode: "fullAccess",
        }),
      ),
    );
  });

  it("opens Meeting lazily and preserves its selected tab while hidden", async () => {
    const visit = vi.fn(async () => undefined);
    const loadMeeting = vi.fn(meetingLoader);
    const onSelectThread = vi.fn();
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          false,
          {
            conversation: {
              prewarm: vi.fn(async () => undefined),
              selectThread: onSelectThread,
            },
          },
        )}
        loadMeetingFeature={loadMeeting}
        meeting={meetingBinding(visit)}
      />,
    );

    expect(loadMeeting).not.toHaveBeenCalled();
    expect(
      screen.getAllByRole("button", { name: "打开会议纪要" }),
    ).toHaveLength(1);
    expect(
      screen.queryByRole("heading", { name: "会议" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开会议纪要" }));
    expect(await screen.findByRole("heading", { name: "会议" })).toBeVisible();
    expect(loadMeeting).toHaveBeenCalledOnce();
    expect(visit).toHaveBeenCalledOnce();
    expect(onSelectThread).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "会议纪要" }));
    expect(screen.getByRole("tabpanel", { name: "会议纪要" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    expect(
      screen.getByRole("tab", { name: "会议纪要", hidden: true }),
    ).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("button", { name: "打开会议纪要" }));
    expect(screen.getByRole("tabpanel", { name: "会议纪要" })).toBeVisible();
    expect(loadMeeting).toHaveBeenCalledOnce();
    expect(visit).toHaveBeenCalledOnce();
  });

  it("isolates a Meeting load failure and retries without breaking conversation", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const loader = vi
      .fn()
      .mockRejectedValueOnce(new Error("meeting chunk unavailable"))
      .mockResolvedValueOnce({ default: MeetingFeature });
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          false,
          { conversation: { prewarm: vi.fn(async () => undefined) } },
        )}
        loadMeetingFeature={loader}
        meeting={meetingBinding()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "打开会议纪要" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("会议加载失败");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("heading", { name: "会议" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    expect(screen.getByLabelText("发送消息")).toBeVisible();
  });

  it("opens the selected channel lazily and preserves the conversation draft", async () => {
    const onLoadHome = vi.fn(async () => undefined);
    const selectedChannel = selectedChannelBinding(onLoadHome);
    selectedChannel.wechat.state = {
      ...selectedChannel.wechat.state,
      catalog: {
        categories: [
          {
            categoryId: "wechat-uncategorized",
            serverCategoryId: null,
            serverName: null,
            displayName: "未分类",
            origin: "system",
            localSortOrder: 0,
            hidden: false,
          },
        ],
        accounts: [],
      },
      catalogStatus: "ready",
      articlesStatus: "ready",
    };
    const { container } = render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          false,
          {},
        )}
        loadSelectedChannelFeature={selectedChannelLoader}
        selectedChannel={selectedChannel}
        selectedChannelConversation={selectedChannelConversation()}
      />,
    );
    fireEvent.change(screen.getByLabelText("发送消息"), {
      target: { value: "保留这段草稿" },
    });

    fireEvent.click(screen.getByRole("button", { name: "首页" }));

    await screen.findByRole("tab", { name: "为你推荐" });
    expect(onLoadHome).not.toHaveBeenCalled();
    expect(container.querySelector(".window-titlebar-drag-region")).toBeNull();
    const selectedTitlebar = screen.getByRole("banner", {
      name: "首页导航",
    });
    expect(
      within(selectedTitlebar).getByRole("heading", { name: "首页" }),
    ).toBeVisible();
    expect(screen.getByRole("tab", { name: "为你推荐" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tab", { name: "已收藏" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    expect(screen.getByRole("tab", { name: "Readlist" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    expect(
      screen.getByRole("heading", {
        name: /为你推荐/,
      }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "管理信息源" }));
    expect(await screen.findByLabelText("按分类筛选")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "收起侧栏" }));
    const expandRail = within(selectedTitlebar).getByRole("button", {
      name: "展开侧栏",
    });
    expect(expandRail).toBeVisible();
    expect(screen.getAllByRole("button", { name: "展开侧栏" })).toHaveLength(1);

    fireEvent.click(expandRail);
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    expect(screen.getByLabelText("发送消息")).toHaveValue("保留这段草稿");
  });

  it("keeps the selected-channel feature mounted when returning to conversation", async () => {
    const selectedChannel = selectedChannelBinding();
    selectedChannel.wechat.state = {
      ...selectedChannel.wechat.state,
      catalog: { categories: [], accounts: [] },
      catalogStatus: "ready",
      articlesStatus: "ready",
    };
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          false,
          {},
        )}
        loadSelectedChannelFeature={selectedChannelLoader}
        selectedChannel={selectedChannel}
        selectedChannelConversation={selectedChannelConversation()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "首页" }));
    await screen.findByRole("heading", { name: "首页" });
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));

    expect(
      screen.getByRole("heading", { name: "首页", hidden: true }),
    ).toBeInTheDocument();
  });

  it("opens products lazily and retains each mounted product instance", async () => {
    const load = vi.fn(async () => undefined);
    const closeReader = vi.fn();
    const researchRepository: ResearchRepositoryFeatureBinding = {
      authorityKey: "service-1:user-1",
      brokerReports: {
        recentlyRead: [],
        state: initialWorkbenchState().researchRepository.brokerReports,
        actions: {
          clearSearch: vi.fn(),
          closeReader,
          contentSource: vi.fn(),
          download: vi.fn(),
          load,
          loadRecent: vi.fn(),
          loadMoreRecent: vi.fn(),
          loadMore: vi.fn(),
          markRead: vi.fn(),
          openReport: vi.fn(),
          reloadLatest: vi.fn(),
          refresh: vi.fn(),
          search: vi.fn(),
          setScrollTop: vi.fn(),
        },
      },
    };
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          false,
          {},
        )}
        loadResearchRepositoryFeature={researchRepositoryLoader}
        loadSelectedChannelFeature={selectedChannelLoader}
        researchRepository={researchRepository}
        selectedChannel={selectedChannelBinding()}
        selectedChannelConversation={selectedChannelConversation()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "首页" }));
    expect(
      await screen.findByRole("heading", { name: "首页" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "研报仓库" }));

    await waitFor(() => expect(load).toHaveBeenCalledOnce());
    expect(closeReader).toHaveBeenCalledOnce();
    expect(
      screen.getByRole("heading", { name: "首页", hidden: true }),
    ).toBeInTheDocument();
    const titlebar = screen.getByRole("banner", { name: "研报仓库导航" });
    expect(
      within(titlebar).getByRole("heading", { name: "研报仓库" }),
    ).toBeVisible();
    fireEvent.click(
      within(titlebar).getByRole("button", { name: "返回上一页" }),
    );
    expect(
      await screen.findByRole("heading", { name: "首页" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "研报仓库" }));
    expect(
      within(titlebar).getByRole("heading", { name: "研报仓库" }),
    ).toBeVisible();
    expect(closeReader).toHaveBeenCalledTimes(2);
    fireEvent.click(
      within(titlebar).getByRole("button", { name: "返回研报仓库总览" }),
    );
    expect(closeReader).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole("button", { name: "收起侧栏" }));
    expect(
      within(titlebar).getByRole("button", { name: "展开侧栏" }),
    ).toBeVisible();

    fireEvent.click(within(titlebar).getByRole("button", { name: "展开侧栏" }));
    fireEvent.click(screen.getByRole("button", { name: "首页" }));
    expect(
      await screen.findByRole("heading", { name: "首页" }),
    ).toBeVisible();
    expect(load).toHaveBeenCalledOnce();
  });

  it("keeps broker-report history out of the navigation rail", async () => {
    const report = {
      id: `rh_${"a".repeat(64)}`,
      title: "已阅读的量子行业研报",
      institution: "研究所",
      author: "分析师",
      reportDate: "20260722",
      tsCode: null,
      securityName: null,
      industryName: "量子",
      reportType: "行业研究",
      sizeBytes: 1024,
      contentVersion: `cv_${"b".repeat(64)}`,
      readAtMs: 100,
      lastReadAtMs: 100,
      downloadState: "notDownloaded" as const,
    };
    const openReport = vi.fn();
    const brokerReportsState =
      initialWorkbenchState().researchRepository.brokerReports;
    const researchRepository: ResearchRepositoryFeatureBinding = {
      authorityKey: "service-1:user-1",
      brokerReports: {
        recentlyRead: [report],
        state: {
          ...brokerReportsState,
          activeReportId: report.id,
          history: [report],
          historyPage: {
            ...brokerReportsState.historyPage,
            status: "ready",
          },
          recentlyRead: [report],
          mode: "reader",
        },
        actions: {
          clearSearch: vi.fn(),
          closeReader: vi.fn(),
          contentSource: vi.fn(),
          download: vi.fn(),
          load: vi.fn(),
          loadRecent: vi.fn(),
          loadMoreRecent: vi.fn(),
          loadMore: vi.fn(),
          markRead: vi.fn(),
          openReport,
          reloadLatest: vi.fn(),
          refresh: vi.fn(),
          search: vi.fn(),
          setScrollTop: vi.fn(),
        },
      },
    };
    render(
      <WorkbenchShell
        {...shellBindings(
          {
            ...initialWorkbenchState(),
            ...readyModelState,
            rootState: "ready",
          },
          false,
          {},
        )}
        researchRepository={researchRepository}
      />,
    );

    expect(screen.getByRole("button", { name: "研报仓库" })).toBeVisible();
    expect(screen.queryByText(report.title)).not.toBeInTheDocument();
    expect(openReport).not.toHaveBeenCalled();
  });
});

function pptProReadyState() {
  return {
    ...initialWorkbenchState(),
    rootState: "ready" as const,
    // PPT Pro's model is reserved, so it is never the ordinary selection.
    selectedModelId: "qwen/qwen3.8-flash",
    catalogStatus: "ready" as const,
    capabilities: [],
    failure: shellFailure("capability_catalog_unavailable"),
    providerCatalog: {
      defaultModel: "qwen/qwen3.8-flash",
      modelProviders: [
        {
          id: "openai",
          displayName: "OpenAI",
          selectable: true,
          credentialStatus: "managed" as const,
          models: [
            {
              id: "openai/gpt-5.6-sol",
              displayName: "GPT-5.6 Sol",
              // The Local Backend reserves this model for PPT Pro. A fixture that said
              // false here let the shell's PPT Pro model lookup pass in tests
              // while it always resolved to null in the real app.
              reserved: true,
            },
          ],
        },
        {
          id: "qwen",
          displayName: "Qwen",
          selectable: true,
          credentialStatus: "verified" as const,
          models: [
            {
              id: "qwen/qwen3.8-flash",
              displayName: "Qwen3.8 Flash",
              reserved: false,
              supportedReasoningEfforts: ["high", "xhigh"] as ["high", "xhigh"],
              defaultReasoningEffort: "high" as const,
            },
          ],
        },
      ],
      searchServices: [],
    },
  };
}

function pptProThread(id: string) {
  return {
    id,
    name: "投委会 PPT",
    preview: "PPT Pro 首条需求保持可见",
    ephemeral: false,
    modelProvider: "catalyst" as const,
    model: "openai/gpt-5.6-sol",
    cwd: "/workspace",
    threadSource: "catalyst:ppt-pro",
    reasoningEffort: "high" as const,
    turns: [
      {
        id: "turn-ppt",
        state: "completed" as const,
        items: [
          {
            id: "user-ppt",
            kind: "userMessage" as const,
            state: "completed" as const,
            text: "PPT Pro 首条需求保持可见",
          },
        ],
      },
    ],
  };
}
