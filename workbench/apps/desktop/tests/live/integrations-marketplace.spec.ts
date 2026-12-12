import type { Page } from "@playwright/test";

import type { LocalBackendTestClient } from "../support/local-backend-test-client";
import { expect, test } from "../support/desktop-fixture";

const pluginId = process.env.CATALYST_TEST_PLUGIN_ID;
const oauthMcpUrl = process.env.CATALYST_TEST_OAUTH_MCP_URL;

test("marketplace lifecycle and safe MCP configuration persist across Local Backend restart", async ({ page, localBackend }, testInfo) => {
  test.setTimeout(300_000);
  test.skip(!pluginId, "requires CATALYST_TEST_PLUGIN_ID");
  test.skip(!oauthMcpUrl, "requires CATALYST_TEST_OAUTH_MCP_URL");
  await page.reload();
  await expect(page.getByRole("application", { name: "Cata" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Plugins" })).toBeEnabled({ timeout: 60_000 });

  const suffix = `${Date.now()}`;
  const mcpName = `desktop-e2e-${suffix}`;
  const oauthMcpName = `desktop-oauth-e2e-${suffix}`;
  let pluginInitiallyInstalled: boolean | undefined;
  const createdMcpNames: string[] = [];

  try {
    const mcpInventory = await localBackend.get<{
      stdioRecipes: Array<{ displayName: string; id: string; version: string }>;
    }>("/v1/integrations/mcp");
    const fetchRecipe = mcpInventory.stdioRecipes.find((recipe) => (
      recipe.id === "fetch-uvx" && recipe.version === "1"
    ));
    test.skip(
      !fetchRecipe,
      "requires the Local Backend-published fetch-uvx@1 disposable stdio recipe",
    );

    const catalog = await localBackend.get<{
      plugins: Array<{ id: string; displayName: string; installed: boolean }>;
    }>("/v1/integrations/catalog");
    const plugin = catalog.plugins.find((candidate) => candidate.id === pluginId);
    expect(plugin, `Plugin fixture ${pluginId} is unavailable`).toBeDefined();
    pluginInitiallyInstalled = plugin!.installed;

    await page!.getByRole("button", { name: "Plugins" }).click();
    await expect(page!.getByRole("heading", { name: "Plugins" })).toBeVisible();
    const pluginCard = page!.getByRole("article", { name: plugin!.displayName });
    await expect(pluginCard).toBeVisible();

    if (pluginInitiallyInstalled) {
      await confirmCardAction(page!, pluginCard, `移除 ${plugin!.displayName}`, "确认移除");
      await expect(pluginCard.getByRole("button", { name: `安装 ${plugin!.displayName}` })).toBeVisible();
      await confirmCardAction(page!, pluginCard, `安装 ${plugin!.displayName}`, "确认安装");
      await expect(pluginCard.getByRole("button", { name: `移除 ${plugin!.displayName}` })).toBeVisible();
    } else {
      await confirmCardAction(page!, pluginCard, `安装 ${plugin!.displayName}`, "确认安装");
      await expect(pluginCard.getByRole("button", { name: `移除 ${plugin!.displayName}` })).toBeVisible();
      await confirmCardAction(page!, pluginCard, `移除 ${plugin!.displayName}`, "确认移除");
      await expect(pluginCard.getByRole("button", { name: `安装 ${plugin!.displayName}` })).toBeVisible();
    }

    await page!.getByRole("tab", { name: "MCP" }).click();
    await page!.getByRole("button", { name: "添加 MCP 服务器" }).click();
    const dialog = page!.getByRole("dialog", { name: "添加 MCP 服务器" });
    await dialog.getByRole("textbox", { name: "服务器名称" }).fill(mcpName);
    await dialog.getByRole("checkbox", { name: "启用服务器" }).uncheck();
    await dialog.getByRole("combobox", { name: "受控配方" }).click();
    await page!.getByRole("option", { name: fetchRecipe!.displayName }).click();
    await dialog.getByRole("button", { name: "保存服务器" }).click();
    createdMcpNames.push(mcpName);
    await expect(page!.getByRole("article", { name: mcpName })).toBeVisible();

    createdMcpNames.push(oauthMcpName);
    await upsertMcpServerAndVerify(localBackend, oauthMcpName, {
      enabled: true,
      required: false,
      transport: {
        type: "http",
        url: oauthMcpUrl,
        bearerTokenEnvVar: null,
        envHttpHeaders: [],
      },
    });

    await page!.evaluate(async () => {
      await window.catalystDesktop.shutdownLocalBackend();
    });
    await page!.reload();
    await page!.getByRole("button", { name: "Plugins" }).click();
    await page!.getByRole("tab", { name: "MCP" }).click();
    await expect(page!.getByRole("article", { name: mcpName })).toBeVisible();

    const oauthCard = page!.getByRole("article", { name: oauthMcpName });
    await expect(oauthCard).toBeVisible();
    await oauthCard.getByRole("button", { name: `登录 ${oauthMcpName}` }).click();
    const oauthLink = oauthCard.getByRole("link", { name: `继续授权 ${oauthMcpName}` });
    await expect(oauthLink).toHaveAttribute("href", /^https:\/\//);
    await expect(oauthLink).toHaveAttribute("rel", "noreferrer");
    await page!.screenshot({ path: testInfo.outputPath("integrations-marketplace.png") });
  } finally {
    for (const createdMcpName of [...createdMcpNames].reverse()) {
      await removeMcpServerAndVerify(localBackend, createdMcpName);
    }
    const restoredMcp = await localBackend.get<{
      servers: Array<{ name: string }>;
    }>("/v1/integrations/mcp");
    expect(restoredMcp.servers.some((server) => createdMcpNames.includes(server.name))).toBe(false);
    if (pluginInitiallyInstalled !== undefined) {
      const current = await localBackend.get<{
        plugins: Array<{ id: string; installed: boolean }>;
      }>("/v1/integrations/catalog");
      const installed = current.plugins.find((candidate) => candidate.id === pluginId)?.installed;
      if (installed !== pluginInitiallyInstalled) {
        await localBackend.request(
          pluginInitiallyInstalled ? "POST" : "DELETE",
          `/v1/integrations/plugins/${encodeURIComponent(pluginId!)}${pluginInitiallyInstalled ? "/install" : ""}`,
        );
      }
      const restored = await localBackend.get<{
        plugins: Array<{ id: string; installed: boolean }>;
      }>("/v1/integrations/catalog");
      expect(restored.plugins.find((candidate) => candidate.id === pluginId)?.installed)
        .toBe(pluginInitiallyInstalled);
    }
  }
});

async function removeMcpServerAndVerify(localBackend: LocalBackendTestClient, name: string): Promise<void> {
  await localBackend.delete(`/v1/integrations/mcp/${encodeURIComponent(name)}`)
    .catch(() => undefined);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const inventory = await localBackend.get<{
        servers: Array<{ name: string }>;
      }>("/v1/integrations/mcp");
      if (!inventory.servers.some((server) => server.name === name)) return;
    } catch {
      // The committed mutation may briefly leave the Runtime inventory unavailable.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`MCP cleanup did not remove ${name}`);
}

async function upsertMcpServerAndVerify(
  localBackend: LocalBackendTestClient,
  name: string,
  request: unknown,
): Promise<void> {
  await localBackend.put(
    `/v1/integrations/mcp/${encodeURIComponent(name)}`,
    request,
  ).catch(() => undefined);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const inventory = await localBackend.get<{
        servers: Array<{ name: string }>;
      }>("/v1/integrations/mcp");
      if (inventory.servers.some((server) => server.name === name)) return;
    } catch {
      // The committed mutation may briefly leave the Runtime inventory unavailable.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`MCP fixture did not create ${name}`);
}

async function confirmCardAction(
  page: Page,
  card: ReturnType<Page["getByRole"]>,
  action: string,
  confirm: string,
) {
  await card.getByRole("button", { name: action }).click();
  await page.getByRole("dialog", { name: action }).getByRole("button", { name: confirm }).click();
}
