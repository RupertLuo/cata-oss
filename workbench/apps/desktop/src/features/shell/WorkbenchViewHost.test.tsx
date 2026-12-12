// Core regression: view selection and feature boundary composition.
// Fixture owner/isolation: this file owns state/DOM; shellBindings creates typed action stubs per call.
// Trigger: this component, consumed binding or shared Shell fixture changes.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/shell/WorkbenchViewHost.test.tsx
// Does not prove production binding subscriptions, Backend authority or real Desktop geometry.

import {
  WorkbenchViewHost,
  type WorkbenchViewHostProps,
} from "./WorkbenchViewHost";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  initialWorkbenchState,
  type WorkbenchState,
} from "../../state/workbench-store";
import {
  ResearchRepositoryFeature,
  type ResearchRepositoryFeatureBinding,
} from "../research-repository/ResearchRepositoryFeature";
import {
  shellBindings,
  type ShellFixtureActions,
} from "./WorkbenchShell.test-fixtures";
import type {
  WorkbenchView,
  WorkbenchViewNavigation,
} from "./controllers/useWorkbenchViewNavigation";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("WorkbenchViewHost", () => {
  it("keeps a visited lazy product mounted while another view is active", async () => {
    const props = hostProps({
      activeView: "researchRepository",
      navigation: navigation({ researchRepository: true }),
      researchRepository: researchRepositoryBinding(),
    });
    const view = render(<WorkbenchViewHost {...props} />);

    expect(
      await screen.findByRole("heading", { name: "研报仓库" }),
    ).toBeVisible();

    view.rerender(<WorkbenchViewHost {...props} activeView="settings" />);

    expect(
      screen.getByRole("heading", { name: "研报仓库", hidden: true }),
    ).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "设置" })).toBeVisible();
  });

  it("routes settings, automations, and integrations without invoking domain commands", () => {
    const actions = shellBindings(readyState()).integrations.actions;
    const props = hostProps({
      actions: { integrations: actions },
      activeView: "settings",
    });
    const view = render(<WorkbenchViewHost {...props} />);
    expect(screen.getByRole("region", { name: "设置" })).toBeVisible();

    view.rerender(<WorkbenchViewHost {...props} activeView="automations" />);
    expect(screen.getByRole("region", { name: "自动化" })).toBeVisible();

    view.rerender(<WorkbenchViewHost {...props} activeView="integrations" />);
    expect(screen.getByRole("heading", { name: "技能库" })).toBeVisible();
    for (const command of Object.values(actions)) {
      expect(command).not.toHaveBeenCalled();
    }
  });

  it("remounts Automations when account authority changes", () => {
    const first = automationDefinition("a", "First");
    const second = automationDefinition("b", "Second");
    const baseState = readyState();
    const state = {
      ...baseState,
      account: {
        accountEpoch: 1,
        accountId: "account-1",
        authenticated: true,
        access: "active" as const,
        capabilities: [],
      },
      serviceInstanceId: "service-1",
      automation: {
        ...baseState.automation,
        definitions: { [first.id]: first, [second.id]: second },
        order: [first.id, second.id],
      },
    };
    const props = hostProps({ activeView: "automations", state });
    const view = render(<WorkbenchViewHost {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Second" }));
    expect(screen.getByRole("region", { name: "Second详情" })).toBeVisible();

    view.rerender(
      <WorkbenchViewHost
        {...hostProps({
          activeView: "automations",
          state: {
            ...state,
            account: { ...state.account, accountEpoch: 2 },
          },
        })}
      />,
    );

    expect(screen.getByRole("region", { name: "First详情" })).toBeVisible();
  });

  it("hands the rail expand control to the todo titlebar", async () => {
    render(
      <WorkbenchViewHost
        {...hostProps({ activeView: "todos" })}
        titlebarLeading={<button type="button">展开侧栏</button>}
        todos={{
          readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [] }),
          updateTodos: vi.fn(),
          aiCreateTodos: vi.fn(),
        }}
      />,
    );

    const titlebar = await screen.findByRole("banner", { name: "待办导航" });
    expect(
      within(titlebar).getByRole("button", { name: "展开侧栏" }),
    ).toBeInTheDocument();
  });

  it("returns a product page through navigation.closeProduct", async () => {
    const closeProduct = vi.fn();
    render(
      <WorkbenchViewHost
        {...hostProps({
          activeView: "researchRepository",
          navigation: {
            ...navigation({ researchRepository: true }),
            closeProduct,
          },
          researchRepository: researchRepositoryBinding(),
        })}
      />,
    );

    const titlebar = await screen.findByRole("banner", {
      name: "研报仓库导航",
    });
    fireEvent.click(
      within(titlebar).getByRole("button", { name: "返回上一页" }),
    );

    expect(closeProduct).toHaveBeenCalledOnce();
  });
});

function hostProps({
  actions = {},
  activeView,
  navigation: navigationValue = navigation(),
  researchRepository,
  state = readyState(),
}: {
  actions?: ShellFixtureActions;
  activeView: WorkbenchView;
  navigation?: Pick<
    WorkbenchViewNavigation,
    "closeProduct" | "openView" | "visitedProducts"
  >;
  researchRepository?: ResearchRepositoryFeatureBinding;
  state?: WorkbenchState;
}): WorkbenchViewHostProps {
  return {
    ...shellBindings(state, false, actions),
    onTodoCountChange: vi.fn(),
    activeView,
    draftThread: false,
    installFrozen: false,
    loaders: {
      researchRepository: researchRepository
        ? () => Promise.resolve({ default: ResearchRepositoryFeature })
        : undefined,
    },
    navigation: navigationValue,
    onOptimisticSubmissionChange: vi.fn(),
    onSelectConversationThread: vi.fn(),
    products: { researchRepository },
  };
}

function automationDefinition(hex: string, name: string) {
  return {
    id: `automation_${hex.repeat(32)}`,
    revision: 1,
    paused: false,
    nextRunAtMs: null,
    createdAtMs: hex === "a" ? 2 : 1,
    updatedAtMs: 2,
    draft: {
      name,
      workspace: "/workspace",
      prompt: "Run",
      model: { providerId: "catalyst", modelId: "catalyst/model" },
      permissionProfileId: ":read-only",
      privateSkills: [],
      timeoutSeconds: 600,
      overlapPolicy: "skip" as const,
      maxConcurrency: 1,
      failurePolicy: { kind: "stop" as const },
      schedule: { kind: "once" as const, at: "2030-01-01T00:00:00Z" },
    },
  };
}

function navigation(
  visited: Partial<WorkbenchViewNavigation["visitedProducts"]> = {},
): Pick<
  WorkbenchViewNavigation,
  "closeProduct" | "openView" | "visitedProducts"
> {
  return {
    closeProduct: vi.fn(),
    openView: vi.fn(),
    visitedProducts: {
      meeting: false,
      researchRepository: false,
      selectedChannel: false,
      ...visited,
    },
  };
}

function readyState(): WorkbenchState {
  return {
    ...initialWorkbenchState(),
    rootState: "ready" as const,
    settings: {
      revision: 1,
      appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
      privacy: { showReasoning: true },
      permissions: {
        approvalPolicy: "onRequest" as const,
        sandbox: "workspaceWrite" as const,
      },
    },
  };
}

function researchRepositoryBinding(): ResearchRepositoryFeatureBinding {
  return {
    authorityKey: "service-1:user-1",
    brokerReports: {
      recentlyRead: [],
      state: initialWorkbenchState().researchRepository.brokerReports,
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
        openReport: vi.fn(),
        reloadLatest: vi.fn(),
        refresh: vi.fn(),
        search: vi.fn(),
        setScrollTop: vi.fn(),
      },
    },
  };
}
