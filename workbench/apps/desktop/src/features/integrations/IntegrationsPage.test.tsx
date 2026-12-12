import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  IntegrationCatalogResource,
  IntegrationMcpResource,
  ThreadPluginGrantsResource,
  ThreadSkillDefaultsResource,
} from "../../local-backend/contracts";
import {
  IntegrationsPage,
  type IntegrationsPageActions,
} from "./IntegrationsPage";

const integrationFailure = {
  status: 503,
  code: "integration_refresh_required",
  message: "Integration data could not be updated.",
  action: "Refresh Integrations and retry.",
  retryable: true,
  diagnostic: {
    source: "local-core" as const,
    rawCode: "PLUGIN_WRITE_FAILED",
    rawMessage: "Plugin registry write failed.",
    rawAction: null,
  },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const catalog = {
  plugins: [{
    id: "drive",
    version: null,
    availableVersion: "1.2.3",
    updateAvailable: false,
    displayName: "Drive",
    description: "Read project files",
    trust: "reviewed",
    installed: false,
    enabled: false,
    permissions: ["filesystem.read"],
    capabilityRoots: [{ id: "drive.read", displayName: "Drive Read" }],
  }, {
    id: "calendar",
    version: "2.0.0",
    availableVersion: "2.0.0",
    updateAvailable: false,
    displayName: "Calendar",
    description: null,
    trust: "builtIn",
    installed: true,
    enabled: true,
    permissions: [],
    capabilityRoots: [{ id: "calendar.read", displayName: "Calendar Read" }],
  }],
  skills: [{
    id: "market-report",
    version: "1.0.0",
    displayName: "Market Report",
    description: "Private market workflow",
    shortDescription: "Private workflow",
    explicitOnly: false,
    enabled: true,
  }, {
    id: "evidence-only",
    version: "1.0.0",
    displayName: "Evidence Only",
    description: "Explicit selection only",
    shortDescription: null,
    explicitOnly: true,
    enabled: true,
  }],
} satisfies IntegrationCatalogResource;

const mcp = {
  servers: [{
    name: "docs",
    enabled: true,
    required: false,
    transport: {
      type: "http",
      endpointLabel: "https://mcp.example.com",
      bearerTokenEnvironmentVariable: "MCP_TOKEN",
      headerEnvironmentVariables: { "X-Tenant": "TENANT_ID" },
    },
    serverName: "Docs",
    serverVersion: "1.0.0",
    authStatus: "notLoggedIn",
    toolNames: ["search"],
    resourceCount: 2,
    resourceTemplateCount: 1,
  }],
  stdioRecipes: [{
    id: "filesystem-npx",
    version: "1",
    displayName: "Filesystem (NPX)",
    runtimeLabel: "npx",
    packageLabel: "@modelcontextprotocol/server-filesystem",
    requiresProject: true,
  }],
} satisfies IntegrationMcpResource;

const skillDefaults = {
  threadId: "thread-1",
  revision: 4,
  skills: [{ id: "market-report", version: "1.0.0" }],
} satisfies ThreadSkillDefaultsResource;

const pluginGrants = {
  threadId: "thread-1",
  revision: 7,
  grants: [{
    pluginId: "calendar",
    version: "2.0.0",
    capabilityRootId: "calendar.read",
    scope: "threadDefault",
  }],
} satisfies ThreadPluginGrantsResource;

function actions(overrides: Partial<IntegrationsPageActions> = {}): IntegrationsPageActions {
  return {
    onInstallPlugin: vi.fn(async () => undefined),
    onReloadMcpServers: vi.fn(async () => undefined),
    onRemoveMcpServer: vi.fn(async () => undefined),
    onSetSkillEnabled: vi.fn(async () => undefined),
    onStartMcpOauth: vi.fn(async () => ({
      authorizationUrl: "https://auth.example.com/start",
    })),
    onUninstallPlugin: vi.fn(async () => undefined),
    onUpdateThreadPluginGrants: vi.fn(async () => undefined),
    onUpdateThreadSkillDefaults: vi.fn(async () => undefined),
    onUpsertMcpServer: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderPage({
  pageActions = actions(),
  pageCatalog = catalog,
  pageMcp = mcp,
  pagePluginGrants = pluginGrants,
  pageSkillDefaults = skillDefaults,
  mutations = {},
  draftThread = false,
  failure = null,
  refreshing = false,
}: {
  pageActions?: IntegrationsPageActions;
  pageCatalog?: IntegrationCatalogResource | null;
  pageMcp?: IntegrationMcpResource | null;
  pagePluginGrants?: ThreadPluginGrantsResource;
  pageSkillDefaults?: ThreadSkillDefaultsResource;
  mutations?: Record<string, { status: "pending" } | { status: "failed"; failure: typeof integrationFailure }>;
  draftThread?: boolean;
  failure?: typeof integrationFailure | null;
  refreshing?: boolean;
} = {}) {
  return render(
    <IntegrationsPage
      actions={pageActions}
      activeThreadId={draftThread ? null : "thread-1"}
      catalog={pageCatalog}
      draftThread={draftThread}
      failure={failure}
      mcp={pageMcp}
      mutations={mutations}
      pluginGrants={draftThread ? null : pagePluginGrants}
      refreshing={refreshing}
      skillDefaults={draftThread ? null : pageSkillDefaults}
      threadRefreshing={false}
    />,
  );
}

describe("IntegrationsPage", () => {
  it("distinguishes unavailable catalogs from catalogs that are still loading", () => {
    const { rerender } = renderPage({
      failure: integrationFailure,
      pageCatalog: null,
      pageMcp: null,
    });

    expect(screen.getByRole("alert")).toHaveTextContent("集成信息未能更新。");
    expect(screen.getByRole("alert")).not.toHaveTextContent(integrationFailure.message);
    expect(screen.queryByText("正在加载插件目录")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Private Skills" }));
    expect(screen.queryByText("正在加载技能目录")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    expect(screen.queryByText("正在加载 MCP 清单")).toBeNull();
    expect(screen.queryByRole("button", { name: "添加 MCP 服务器" })).toBeNull();

    rerender(
      <IntegrationsPage
        actions={actions()}
        activeThreadId="thread-1"
        catalog={null}
        draftThread={false}
        failure={null}
        mcp={null}
        mutations={{}}
        pluginGrants={pluginGrants}
        refreshing
        skillDefaults={skillDefaults}
        threadRefreshing={false}
      />,
    );
    expect(screen.getByText("正在加载 MCP 清单")).toBeVisible();
  });

  it("records a synchronously thrown Integration action with the semantic operation", async () => {
    const record = vi.fn(async () => true);
    vi.stubGlobal("catalystDesktop", { diagnostics: { record } });
    const reload = vi.fn(() => {
      throw new Error("synchronous reload failure");
    });
    renderPage({ pageActions: actions({ onReloadMcpServers: reload }) });

    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    fireEvent.click(screen.getByRole("button", { name: "重新加载 MCP" }));

    expect(reload).toHaveBeenCalledOnce();
    await waitFor(() => expect(record).toHaveBeenCalledWith(expect.objectContaining({
      operation: "integrations.action",
      code: "renderer_failure",
    })));
  });

  it("renders one exact contextual mutation failure with diagnostics", () => {
    renderPage({
      failure: null,
      mutations: {
        "plugin:calendar": { status: "failed", failure: integrationFailure },
      },
    });

    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("集成信息未能更新。");
    expect(alerts[0]).not.toHaveTextContent(integrationFailure.message);
    expect(alerts[0]).not.toHaveTextContent("PLUGIN_WRITE_FAILED");
    expect(screen.getByText("PLUGIN_WRITE_FAILED")).not.toBeVisible();
    expect(screen.getAllByText(/Plugin registry write failed/).length).toBeGreaterThan(0);
  });

  it("moves tab focus and selection with arrow keys", () => {
    renderPage();
    const plugins = screen.getByRole("tab", { name: "Plugins" });
    const skills = screen.getByRole("tab", { name: "Private Skills" });
    plugins.focus();

    fireEvent.keyDown(plugins, { key: "ArrowRight" });
    expect(skills).toHaveFocus();
    expect(skills).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(skills, { key: "ArrowLeft" });
    expect(plugins).toHaveFocus();
    expect(plugins).toHaveAttribute("aria-selected", "true");
  });

  it("renders Plugin policy and confirms install with focus restore", async () => {
    const install = vi.fn(async () => undefined);
    renderPage({ pageActions: actions({ onInstallPlugin: install }) });

    expect(screen.getByRole("heading", { name: "Plugins" })).toBeVisible();
    const drive = screen.getByRole("article", { name: "Drive" });
    expect(within(drive).getByText("已审核")).toBeVisible();
    expect(within(drive).getByText("filesystem.read")).toBeVisible();
    const installButton = within(drive).getByRole("button", { name: "安装 Drive" });
    installButton.focus();
    fireEvent.click(installButton);
    const dialog = screen.getByRole("alertdialog", { name: "安装 Drive" });
    await waitFor(() => {
      expect(within(dialog).getByRole("button", { name: "确认安装" })).toHaveFocus();
    });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog", { name: "安装 Drive" })).not.toBeInTheDocument();
      expect(installButton).toHaveFocus();
    });

    fireEvent.click(installButton);
    fireEvent.click(screen.getByRole("button", { name: "确认安装" }));
    await waitFor(() => expect(install).toHaveBeenCalledWith("drive"));
  });

  it("disables only the pending resource and shows stable mutation failures", () => {
    renderPage({
      failure: {
        ...integrationFailure,
        code: "integration_revision_stale",
        message: "Integration data changed.",
      },
      mutations: {
        "plugin:drive": { status: "pending" },
        "plugin:calendar": { status: "failed", failure: integrationFailure },
      },
    });

    expect(screen.getByRole("button", { name: "安装 Drive" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "移除 Calendar" })).toBeEnabled();
    expect(screen.getAllByRole("alert")[0]).toHaveTextContent("集成信息已在其他位置更新。");
    expect(screen.getAllByRole("alert")[0]).not.toHaveTextContent("Integration data changed.");
    expect(screen.getAllByRole("alert")[1]).toHaveTextContent("集成信息未能更新。");
  });

  it("manages private Skill enablement and revisioned thread defaults", async () => {
    const setEnabled = vi.fn(async () => undefined);
    const updateDefaults = vi.fn(async () => undefined);
    renderPage({
      pageActions: actions({
        onSetSkillEnabled: setEnabled,
        onUpdateThreadSkillDefaults: updateDefaults,
      }),
    });
    fireEvent.click(screen.getByRole("tab", { name: "Private Skills" }));

    expect(screen.getByText("Private market workflow")).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "默认使用 Evidence Only" }))
      .toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: "禁用 Market Report" }));
    fireEvent.click(screen.getByRole("button", { name: "确认禁用" }));
    await waitFor(() => expect(setEnabled).toHaveBeenCalledWith("market-report", false));

    fireEvent.click(screen.getByRole("checkbox", { name: "默认使用 Market Report" }));
    await waitFor(() => expect(updateDefaults).toHaveBeenCalledWith("thread-1", []));
  });

  it("surfaces and revokes explicit-only, disabled, and orphaned Skill defaults", async () => {
    const updateDefaults = vi.fn(async () => undefined);
    renderPage({
      pageActions: actions({ onUpdateThreadSkillDefaults: updateDefaults }),
      pageCatalog: {
        ...catalog,
        skills: [
          ...catalog.skills,
          {
            id: "disabled-skill", version: "1.0.0", displayName: "Disabled Skill",
            description: "Disabled", shortDescription: null, explicitOnly: false, enabled: false,
          },
        ],
      },
      pageSkillDefaults: {
        ...skillDefaults,
        skills: [
          { id: "market-report", version: "1.0.0" },
          { id: "evidence-only", version: "1.0.0" },
          { id: "disabled-skill", version: "1.0.0" },
          { id: "orphan-skill", version: "9.9.9" },
        ],
      },
    });
    fireEvent.click(screen.getByRole("tab", { name: "Private Skills" }));

    expect(screen.getByRole("checkbox", { name: "默认使用 Market Report" }))
      .toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("checkbox", { name: "默认使用 Evidence Only" }))
      .toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("checkbox", { name: "默认使用 Disabled Skill" }))
      .toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("checkbox", {
      name: "移除不可用默认 Skill evidence-only 1.0.0",
    })).toBeChecked();
    expect(screen.getByRole("checkbox", {
      name: "移除不可用默认 Skill disabled-skill 1.0.0",
    })).toBeChecked();
    const orphan = screen.getByRole("checkbox", { name: "移除不可用默认 Skill orphan-skill 9.9.9" });
    expect(orphan).toBeChecked();
    fireEvent.click(orphan);

    await waitFor(() => expect(updateDefaults).toHaveBeenCalledWith("thread-1", [
      { id: "market-report", version: "1.0.0" },
      { id: "evidence-only", version: "1.0.0" },
      { id: "disabled-skill", version: "1.0.0" },
    ]));
  });

  it("explains draft selection and routes thread Plugin grants", async () => {
    const updateGrants = vi.fn(async () => undefined);
    const { rerender } = renderPage({
      pageActions: actions({ onUpdateThreadPluginGrants: updateGrants }),
    });
    const calendar = screen.getByRole("article", { name: "Calendar" });
    fireEvent.click(within(calendar).getByRole("checkbox", {
      name: "默认允许 Calendar Read",
    }));
    await waitFor(() => expect(updateGrants).toHaveBeenCalledWith("thread-1", []));

    rerender(
      <IntegrationsPage
        actions={actions()}
        activeThreadId={null}
        catalog={catalog}
        draftThread
        failure={null}
        mcp={mcp}
        mutations={{}}
        pluginGrants={null}
        refreshing={false}
        skillDefaults={null}
        threadRefreshing={false}
      />,
    );
    expect(screen.getByText(/草稿对话.*发送时应用显式选择/)).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "默认允许 Calendar Read" }))
      .toHaveAttribute("aria-disabled", "true");
  });

  it("surfaces invalid Plugin grants and never fabricates an installed version", async () => {
    const updateGrants = vi.fn(async () => undefined);
    renderPage({
      pageActions: actions({ onUpdateThreadPluginGrants: updateGrants }),
      pageCatalog: {
        ...catalog,
        plugins: [
          ...catalog.plugins.map((plugin) => plugin.id === "calendar"
            ? { ...plugin, installed: false, enabled: false }
            : { ...plugin, installed: true, enabled: true }),
          {
            id: "valid", version: "1.0.0", availableVersion: "1.0.0",
            updateAvailable: false, displayName: "Valid", description: null,
            trust: "reviewed", installed: true, enabled: true, permissions: [],
            capabilityRoots: [{ id: "valid.read", displayName: "Valid Read" }],
          },
        ],
      },
      pagePluginGrants: {
        ...pluginGrants,
        grants: [
          ...pluginGrants.grants,
          {
            pluginId: "orphan", version: "9.9.9", capabilityRootId: "root",
            scope: "threadDefault",
          },
        ],
      },
    });

    expect(screen.queryByRole("checkbox", { name: "默认允许 Drive Read" })).not.toBeInTheDocument();
    expect(screen.getByText(/无法确认 Drive 的已安装版本/)).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "默认允许 Valid Read" }))
      .toHaveAttribute("aria-disabled", "true");
    const staleCalendar = screen.getByRole("checkbox", {
      name: "移除不可用授权 calendar calendar.read 2.0.0",
    });
    const orphan = screen.getByRole("checkbox", {
      name: "移除不可用授权 orphan root 9.9.9",
    });
    expect(staleCalendar).toBeChecked();
    expect(orphan).toBeChecked();
    fireEvent.click(staleCalendar);

    await waitFor(() => expect(updateGrants).toHaveBeenCalledWith("thread-1", [{
      pluginId: "orphan", version: "9.9.9", capabilityRootId: "root",
      scope: "threadDefault",
    }]));
  });

  it("shows MCP status, opens safe configuration, and exposes only an OAuth link", async () => {
    const startOauth = vi.fn(async () => ({
      authorizationUrl: "https://auth.example.com/start",
    }));
    renderPage({ pageActions: actions({ onStartMcpOauth: startOauth }) });
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));

    const server = screen.getByRole("article", { name: "docs" });
    expect(within(server).getByText("尚未登录")).toBeVisible();
    expect(within(server).getByText("https://mcp.example.com")).toBeVisible();
    fireEvent.click(within(server).getByRole("button", { name: "登录 docs" }));
    const link = await screen.findByRole("link", { name: "继续授权 docs" });
    expect(startOauth).toHaveBeenCalledWith("docs");
    expect(link).toHaveAttribute("href", "https://auth.example.com/start");
    expect(link).toHaveAttribute("rel", "noreferrer");

    fireEvent.click(screen.getByRole("button", { name: "添加 MCP 服务器" }));
    expect(screen.getByRole("dialog", { name: "添加 MCP 服务器" })).toBeVisible();
    expect(screen.queryByLabelText(/密码|密钥|Token 值/)).not.toBeInTheDocument();
  });

  it("disables every MCP inventory action while any MCP mutation is pending", () => {
    renderPage({ mutations: { "mcp:other": { status: "pending" } } });
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));

    expect(screen.getByRole("button", { name: "添加 MCP 服务器" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "重新加载 MCP" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "登录 docs" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "重新配置 docs" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "移除 docs" })).toBeDisabled();
  });

  it("disables an already-open MCP confirmation when another MCP mutation starts", () => {
    const { rerender } = renderPage();
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    fireEvent.click(screen.getByRole("button", { name: "移除 docs" }));
    expect(screen.getByRole("button", { name: "确认移除" })).toBeEnabled();

    rerender(
      <IntegrationsPage
        actions={actions()}
        activeThreadId="thread-1"
        catalog={catalog}
        draftThread={false}
        failure={null}
        mcp={mcp}
        mutations={{ "mcp:other": { status: "pending" } }}
        pluginGrants={pluginGrants}
        refreshing={false}
        skillDefaults={skillDefaults}
        threadRefreshing={false}
      />,
    );

    expect(screen.getByRole("button", { name: "确认移除" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消" })).toHaveFocus();
  });

  it("invalidates OAuth links and ignores late responses when account authority changes", async () => {
    let resolveOauth!: (value: { authorizationUrl: string }) => void;
    const startOauth = vi.fn(() => new Promise<{ authorizationUrl: string }>((resolve) => {
      resolveOauth = resolve;
    }));
    const pageActions = actions({ onStartMcpOauth: startOauth });
    const { rerender } = renderPage({ pageActions });
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    fireEvent.click(screen.getByRole("button", { name: "登录 docs" }));

    rerender(
      <IntegrationsPage
        actions={pageActions}
        activeThreadId="thread-1"
        authorityKey="service-2:user-2"
        catalog={catalog}
        draftThread={false}
        failure={null}
        mcp={{ ...mcp, servers: [{ ...mcp.servers[0] }] }}
        mutations={{}}
        pluginGrants={pluginGrants}
        refreshing={false}
        skillDefaults={skillDefaults}
        threadRefreshing={false}
      />,
    );
    resolveOauth({ authorizationUrl: "https://auth.example.com/stale" });

    await waitFor(() => expect(startOauth).toHaveBeenCalledOnce());
    expect(screen.queryByRole("link", { name: "继续授权 docs" })).not.toBeInTheDocument();
  });

  it("preserves OAuth across identical refresh but clears it for explicit MCP authority changes", async () => {
    const reload = vi.fn(async () => undefined);
    const pageActions = actions({ onReloadMcpServers: reload });
    const { rerender } = renderPage({ pageActions });
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    fireEvent.click(screen.getByRole("button", { name: "登录 docs" }));
    expect(await screen.findByRole("link", { name: "继续授权 docs" })).toBeVisible();

    rerender(
      <IntegrationsPage
        actions={pageActions}
        activeThreadId="thread-1"
        catalog={catalog}
        draftThread={false}
        failure={null}
        mcp={{ ...mcp, servers: mcp.servers.map((server) => ({ ...server })) }}
        mutations={{}}
        pluginGrants={pluginGrants}
        refreshing={false}
        skillDefaults={skillDefaults}
        threadRefreshing={false}
      />,
    );
    expect(screen.getByRole("link", { name: "继续授权 docs" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "重新加载 MCP" }));
    expect(screen.queryByRole("link", { name: "继续授权 docs" })).not.toBeInTheDocument();
    expect(reload).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "登录 docs" }));
    expect(await screen.findByRole("link", { name: "继续授权 docs" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重新配置 docs" }));
    expect(screen.queryByRole("link", { name: "继续授权 docs" })).not.toBeInTheDocument();
  });

  it("never renders an OAuth link for a synchronously authenticated server", async () => {
    const pageActions = actions();
    const { rerender } = renderPage({ pageActions });
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    fireEvent.click(screen.getByRole("button", { name: "登录 docs" }));
    expect(await screen.findByRole("link", { name: "继续授权 docs" })).toBeVisible();
    rerender(
      <IntegrationsPage
        actions={pageActions}
        activeThreadId="thread-1"
        catalog={catalog}
        draftThread={false}
        failure={null}
        mcp={{ ...mcp, servers: [{ ...mcp.servers[0], authStatus: "oauth" }] }}
        mutations={{}}
        pluginGrants={pluginGrants}
        refreshing={false}
        skillDefaults={skillDefaults}
        threadRefreshing={false}
      />,
    );
    expect(screen.queryByRole("link", { name: "继续授权 docs" })).not.toBeInTheDocument();
  });

  it("accepts only the newest OAuth attempt and clears it before remove/re-add", async () => {
    const resolvers: Array<(value: { authorizationUrl: string }) => void> = [];
    const startOauth = vi.fn(() => new Promise<{ authorizationUrl: string }>((resolve) => {
      resolvers.push(resolve);
    }));
    const remove = vi.fn(async () => undefined);
    const pageActions = actions({ onRemoveMcpServer: remove, onStartMcpOauth: startOauth });
    const { rerender } = renderPage({ pageActions });
    fireEvent.click(screen.getByRole("tab", { name: "MCP" }));
    const login = screen.getByRole("button", { name: "登录 docs" });
    fireEvent.click(login);
    fireEvent.click(login);
    resolvers[1]({ authorizationUrl: "https://auth.example.com/new" });
    const link = await screen.findByRole("link", { name: "继续授权 docs" });
    expect(link).toHaveAttribute("href", "https://auth.example.com/new");
    resolvers[0]({ authorizationUrl: "https://auth.example.com/old" });
    await waitFor(() => expect(link).toHaveAttribute("href", "https://auth.example.com/new"));

    fireEvent.click(screen.getByRole("button", { name: "移除 docs" }));
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    expect(screen.queryByRole("link", { name: "继续授权 docs" })).not.toBeInTheDocument();
    expect(remove).toHaveBeenCalledWith("docs");
    rerender(
      <IntegrationsPage
        actions={pageActions}
        activeThreadId="thread-1"
        catalog={catalog}
        draftThread={false}
        failure={null}
        mcp={{ ...mcp, servers: [{ ...mcp.servers[0] }] }}
        mutations={{}}
        pluginGrants={pluginGrants}
        refreshing={false}
        skillDefaults={skillDefaults}
        threadRefreshing={false}
      />,
    );
    expect(screen.queryByRole("link", { name: "继续授权 docs" })).not.toBeInTheDocument();
  });
});
