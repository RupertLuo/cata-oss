import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { SkillLibraryPage } from "./SkillLibraryPage";

afterEach(cleanup);
const props = (): ComponentProps<typeof SkillLibraryPage> => ({
  activeThreadId: "thread-1",
  authorityKey: "account-1",
  draftThread: false,
  failure: null,
  refreshing: false,
  threadRefreshing: false,
  mutations: {},
  skillDefaults: {
    threadId: "thread-1",
    revision: 1,
    skills: [{ id: "research", version: "1" }],
  },
  pluginGrants: { threadId: "thread-1", revision: 1, grants: [] },
  catalog: {
    skills: [
      {
        id: "research",
        version: "1",
        displayName: "深度研究",
        description: "多来源检索与证据核对",
        shortDescription: null,
        explicitOnly: false,
        enabled: true,
      },
      {
        id: "notes",
        version: "1",
        displayName: "会议纪要",
        description: "整理行动项",
        shortDescription: null,
        explicitOnly: false,
        enabled: false,
      },
    ],
    plugins: [
      {
        id: "delivery",
        version: "1",
        availableVersion: "1",
        updateAvailable: false,
        displayName: "项目交付",
        description: "交付工作流",
        trust: "thirdParty",
        installed: true,
        enabled: true,
        permissions: ["files.read"],
        capabilityRoots: [],
      },
      {
        id: "drive",
        version: null,
        availableVersion: "1",
        updateAvailable: false,
        displayName: "Drive",
        description: "读取文件",
        trust: "reviewed",
        installed: false,
        enabled: false,
        permissions: ["filesystem.read"],
        capabilityRoots: [],
      },
    ],
  },
  mcp: {
    servers: [
      {
        name: "docs",
        enabled: true,
        required: false,
        transport: {
          type: "http",
          endpointLabel: "https://example.com/mcp",
          bearerTokenEnvironmentVariable: null,
          headerEnvironmentVariables: {},
        },
        serverName: "Docs",
        serverVersion: "1",
        authStatus: "notLoggedIn",
        toolNames: ["search_docs"],
        resourceCount: 0,
        resourceTemplateCount: 0,
      },
    ],
    stdioRecipes: [],
  },
  onStartConversation: vi.fn(),
  actions: {
    onInstallPlugin: vi.fn(async () => undefined),
    onUninstallPlugin: vi.fn(async () => undefined),
    onSetSkillEnabled: vi.fn(async () => undefined),
    onReloadMcpServers: vi.fn(async () => undefined),
    onRemoveMcpServer: vi.fn(async () => undefined),
    onStartMcpOauth: vi.fn(async () => ({
      authorizationUrl: "https://example.com/auth",
    })),
    onUpdateThreadPluginGrants: vi.fn(async () => undefined),
    onUpdateThreadSkillDefaults: vi.fn(async () => undefined),
    onUpsertMcpServer: vi.fn(async () => undefined),
  },
});

describe("SkillLibraryPage", () => {
  it("warns about incomplete local skills while keeping available skills usable", () => {
    const p = props();
    p.catalog!.localSkillsIncomplete = true;
    p.catalog!.skills.push({
      id: "local-skill-123",
      version: "local",
      displayName: "公共研究",
      description: "本地技能",
      shortDescription: null,
      explicitOnly: true,
      enabled: true,
      source: "local",
      protected: false,
    });
    render(<SkillLibraryPage {...p} />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "部分本地技能未能完成加载，当前列表可能不完整。",
    );
    expect(screen.getByRole("article", { name: "公共研究" })).toBeVisible();
    expect(screen.getByRole("article", { name: "深度研究" })).toBeVisible();
    expect(screen.getByRole("button", { name: "添加 Skill" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "打开 公共研究" }));
    expect(screen.getByRole("button", { name: "禁用 公共研究" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "技能库" }));
    fireEvent.click(screen.getByRole("tab", { name: "Plugin" }));
    expect(screen.queryByText("部分本地技能未能完成加载，当前列表可能不完整。")).not.toBeInTheDocument();
  });

  it.each([{}, { localSkillsIncomplete: false }])(
    "does not warn for compatible complete catalogs %j", (metadata) => {
      const p = props();
      render(<SkillLibraryPage {...p} catalog={{ ...p.catalog!, ...metadata }} />);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.getByRole("article", { name: "深度研究" })).toBeVisible();
    },
  );

  it("shows native Skills as local, without treating them as protected or privately versioned", () => {
    const p = props();
    p.onStartConversation = vi.fn();
    p.catalog!.skills.push({ id: "local-skill-123", version: "local", displayName: "公共研究", description: "本地技能", shortDescription: null, explicitOnly: true, enabled: true, source: "local", protected: false });
    render(<SkillLibraryPage {...p} />);
    expect(screen.getByRole("article", { name: "公共研究" })).toHaveTextContent("本地配置");
    fireEvent.click(screen.getByRole("button", { name: "打开 公共研究" }));
    expect(screen.queryByText("实现受保护")).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "默认使用 公共研究" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "禁用 公共研究" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "用对话修改" }));
    expect(p.onStartConversation).toHaveBeenCalledWith(expect.stringContaining("修改 Skill「公共研究」"));
  });

  it("shows added resources, searches descriptions, and never guesses authorship", () => {
    render(<SkillLibraryPage {...props()} />);
    expect(screen.getByRole("tab", { name: "Skill" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("article", { name: "深度研究" })).toBeVisible();
    expect(
      screen.queryByRole("article", { name: "会议纪要" }),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "证据" },
    });
    expect(screen.getByRole("article", { name: "深度研究" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("来源"), {
      target: { value: "self" },
    });
    expect(screen.getByText("暂时无法按创建者筛选，已创建的资源可先在「全部」中查找。")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    fireEvent.click(screen.getByRole("tab", { name: "Plugin" }));
    expect(screen.getByRole("article", { name: "项目交付" })).toHaveTextContent(
      "第三方",
    );
    expect(
      screen.queryByRole("article", { name: "Drive" }),
    ).not.toBeInTheDocument();
  });

  it("combines local source and keyword filters while preserving them across details", () => {
    const p = props();
    p.catalog!.skills.push({
      ...p.catalog!.skills[0],
      id: "local-report",
      displayName: "Local Report",
      description: "本地证据核对",
      source: "local",
      protected: false,
    });
    render(<SkillLibraryPage {...p} />);
    expect(screen.getByText("当前显示 2 项")).toBeVisible();
    fireEvent.change(screen.getByLabelText("来源"), { target: { value: "local" } });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "  REPORT  " } });
    expect(screen.getByRole("article", { name: "Local Report" })).toBeVisible();
    expect(screen.queryByRole("article", { name: "深度研究" })).not.toBeInTheDocument();
    expect(screen.getByText("当前显示 1 项")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "打开 Local Report" }));
    fireEvent.click(screen.getByRole("button", { name: "技能库" }));
    expect(screen.getByLabelText("来源")).toHaveValue("local");
    expect(screen.getByRole("searchbox")).toHaveValue("  REPORT  ");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "不存在" } });
    expect(screen.getByText("当前显示 0 项")).toBeVisible();
    expect(screen.getByText("换个关键词或来源，或清除当前筛选。")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getByText("当前显示 2 项")).toBeVisible();
    fireEvent.change(screen.getByLabelText("来源"), { target: { value: "Catalyst" } });
    expect(screen.getByRole("article", { name: "深度研究" })).toBeVisible();
    expect(screen.queryByRole("article", { name: "Local Report" })).not.toBeInTheDocument();
  });

  it("offers sources appropriate to each resource type and resets filters when switching tabs", () => {
    render(<SkillLibraryPage {...props()} />);
    const sources = () => within(screen.getByLabelText("来源"))
      .getAllByRole("option").map((option) => option.textContent);
    expect(sources()).toEqual(["全部", "我创建的", "Catalyst", "本地配置"]);
    fireEvent.change(screen.getByLabelText("来源"), { target: { value: "Catalyst" } });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "研究" } });
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    expect(sources()).toEqual(["全部", "我创建的", "本地配置"]);
    expect(screen.getByLabelText("来源")).toHaveValue("all");
    expect(screen.getByRole("searchbox")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("来源"), { target: { value: "local" } });
    expect(screen.getByRole("article", { name: "docs" })).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Plugin" }));
    expect(sources()).toEqual(["全部", "我创建的", "Catalyst", "第三方"]);
    fireEvent.change(screen.getByLabelText("来源"), { target: { value: "thirdParty" } });
    expect(screen.getByRole("article", { name: "项目交付" })).toBeVisible();
  });

  it("adds from the catalog and waits for backend state before showing added", async () => {
    const p = props();
    const view = render(<SkillLibraryPage {...p} />);
    fireEvent.click(screen.getByRole("button", { name: "添加 Skill" }));
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByRole("button", { name: "已添加 深度研究" }),
    ).toBeDisabled();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "添加 会议纪要" }),
    );
    await waitFor(() =>
      expect(p.actions.onSetSkillEnabled).toHaveBeenCalledWith("notes", true),
    );
    expect(
      within(dialog).queryByRole("button", { name: "已添加 会议纪要" }),
    ).not.toBeInTheDocument();
    view.rerender(
      <SkillLibraryPage
        {...p}
        mutations={{ "skill:notes": { status: "pending" } }}
      />,
    );
    expect(
      within(dialog).getByRole("button", { name: "添加 会议纪要" }),
    ).toBeDisabled();
    view.rerender(
      <SkillLibraryPage
        {...p}
        catalog={{
          ...p.catalog!,
          skills: p.catalog!.skills.map((s) => ({ ...s, enabled: true })),
        }}
      />,
    );
    expect(
      within(dialog).getByRole("button", { name: "已添加 会议纪要" }),
    ).toBeDisabled();
  });

  it("keeps protected details and thread defaults available without exposing implementation", () => {
    const p = props();
    render(<SkillLibraryPage {...p} />);
    fireEvent.click(screen.getByRole("button", { name: "打开 深度研究" }));
    expect(screen.getByText("实现受保护")).toBeVisible();
    expect(screen.queryByText("Instructions")).not.toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: "默认使用 深度研究" }),
    ).toBeChecked();
    expect(
      screen.queryByRole("button", { name: "用对话修改" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "技能库" }));
    expect(screen.getByRole("searchbox", { name: "搜索 Skill" })).toBeVisible();
  });

  it("requires confirmation to remove, and preserves list filters after detail navigation", async () => {
    const p = props();
    render(<SkillLibraryPage {...p} />);
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "深度" },
    });
    fireEvent.click(screen.getByRole("button", { name: "打开 深度研究" }));
    fireEvent.click(screen.getByRole("button", { name: "更多操作 深度研究" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "移除" }));
    expect(p.actions.onSetSkillEnabled).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    await waitFor(() =>
      expect(p.actions.onSetSkillEnabled).toHaveBeenCalledWith(
        "research",
        false,
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("searchbox")).toHaveValue("深度"),
    );
  });

  it("opens real conversation drafts for each resource type and MCP editing", () => {
    const p = props();
    render(<SkillLibraryPage {...p} />);
    for (const type of ["Skill", "MCP", "Plugin"] as const) {
      fireEvent.click(screen.getByRole("tab", { name: type }));
      fireEvent.click(screen.getByRole("button", { name: `新建 ${type}` }));
      expect(p.onStartConversation).toHaveBeenLastCalledWith(
        expect.stringContaining(`创建一个 ${type}`),
      );
    }
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    fireEvent.click(screen.getByRole("button", { name: "用对话修改" }));
    expect(p.onStartConversation).toHaveBeenLastCalledWith(
      expect.stringContaining("MCP「docs」"),
    );
    fireEvent.click(screen.getByRole("button", { name: "打开 docs" }));
    expect(screen.getByText("search_docs")).toBeVisible();
    expect(screen.getByRole("button", { name: "登录 docs" })).toBeVisible();
  });

  it("shows requested plugin permissions before installation and locks writes during updates", async () => {
    const p = props();
    const view = render(<SkillLibraryPage {...p} />);
    fireEvent.click(screen.getByRole("tab", { name: "Plugin" }));
    fireEvent.click(screen.getByRole("button", { name: "添加 Plugin" }));
    expect(screen.getByText("所需权限：filesystem.read")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "添加 Drive" }));
    await waitFor(() =>
      expect(p.actions.onInstallPlugin).toHaveBeenCalledWith("drive"),
    );
    view.rerender(<SkillLibraryPage {...p} readOnly />);
    expect(screen.getByRole("button", { name: "添加 Drive" })).toBeDisabled();
  });
});
