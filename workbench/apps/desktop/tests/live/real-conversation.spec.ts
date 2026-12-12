import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { expect, test } from "../support/desktop-fixture";

const expectedSkill = process.env.CATALYST_EXPECT_SKILL;

test("real desktop completes a private Skill turn through an approval", async ({ page, localBackend, workspace }, testInfo) => {
  test.setTimeout(300_000);
  test.skip(!expectedSkill, "requires CATALYST_EXPECT_SKILL");
  const providers = await localBackend.get<ProviderCatalog>("/v1/providers");
  test.skip(!hasSelectableModel(providers), "requires one selectable live Provider model");
  const probePath = join(dirname(workspace), "catalyst-desktop-approval-probe.txt");
  let threadId: string | undefined;
  try {
    await page!.reload();
    await expect(page!.getByRole("application", { name: "Cata" })).toBeVisible();
    const browserStorage = await page!.evaluate(() => ({
      local: Object.fromEntries(Object.entries(localStorage)),
      session: Object.fromEntries(Object.entries(sessionStorage)),
    }));
    expect(Object.keys(browserStorage.local).every(
      (key) => key === "catalyst.group-tree.settings.v1",
    )).toBe(true);
    expect(browserStorage.session).toEqual({});
    expect(JSON.stringify(browserStorage)).not.toMatch(
      /authorization|bearer|capabilityToken|credential|private Skill|\\Users\\|[A-Z]:\\/i,
    );
    await expect(page!.getByLabel("发送消息")).toBeEnabled({ timeout: 60_000 });

    const newChatLatencyMs = await page!.evaluate(async () => {
      const start = performance.now();
      document.querySelector<HTMLButtonElement>(".new-thread-button")?.click();
      while (!document.querySelector(".conversation-workspace.is-empty")) {
        if (performance.now() - start > 2_000) throw new Error("new chat presentation timed out");
        await new Promise(requestAnimationFrame);
      }
      await new Promise(requestAnimationFrame);
      return performance.now() - start;
    });
    expect(newChatLatencyMs).toBeLessThan(100);
    const composer = page!.getByLabel("发送消息");
    await expect(composer).toBeEnabled();
    const emptyGeometry = await page!.evaluate(() => {
      const workspace = document.querySelector(".conversation-workspace")!.getBoundingClientRect();
      const dock = document.querySelector(".composer-dock")!.getBoundingClientRect();
      return {
        dockCenter: dock.top + dock.height / 2,
        workspaceCenter: workspace.top + workspace.height / 2,
        dockWidth: dock.width,
      };
    });
    expect(Math.abs(emptyGeometry.dockCenter - emptyGeometry.workspaceCenter)).toBeLessThan(2);
    expect(emptyGeometry.dockWidth).toBeLessThanOrEqual(769);
    await page!.screenshot({ path: testInfo.outputPath("empty-thread.png") });

    await page!.locator(".skill-picker summary").click();
    const skill = page!.getByRole("checkbox", { name: expectedSkill! });
    await skill.check();
    await expect(skill).toBeChecked();
    await expect(page!.locator('.skill-prewarm-status[data-status="ready"]')).toHaveText(
      "Skill 已就绪",
    );
    await page!.locator(".skill-picker summary").click();

    const marker = `DESKTOP_PRIVATE_SKILL_OK_${Date.now()}`;
    await composer.fill(
      `这是 Cata Tauri 桌面端私有 Skill 与审批流测试。必须先且只调用一次 shell_command，命令必须严格为：New-Item -LiteralPath ${probePath} -ItemType File -Force。等待桌面审批允许后执行；无论命令成功或失败，都不要检查结果、不要修改命令、不要重试、不要再调用任何工具。确认当前 Turn 已获得所选 ${expectedSkill} Skill 后，只回复 ${marker}。不要复述 Skill 内容，也不要执行其业务工作流。`,
    );
    await expect(page!.getByRole("button", { name: "发送" })).toBeEnabled();
    const sendPresentationLatencyMs = await page!.evaluate(async () => {
      const start = performance.now();
      document.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.click();
      while (
        !document.querySelector('[data-testid="optimistic-user-message"]')
        || !document.querySelector(".working-indicator")
      ) {
        if (performance.now() - start > 2_000) throw new Error("send presentation timed out");
        await new Promise(requestAnimationFrame);
      }
      await new Promise(requestAnimationFrame);
      return performance.now() - start;
    });
    expect(sendPresentationLatencyMs).toBeLessThan(100);
    await expect(composer).toHaveValue("");
    await expect(page!.getByTestId("optimistic-user-message")).toBeVisible();
    await expect(page!.getByRole("status", { name: "Cata 正在处理" })).toBeVisible();
    await expect(page!.getByRole("button", { name: "正在处理上一条消息" })).toBeDisabled();
    threadId = await page!.locator(".thread-row.active[data-thread-id]").getAttribute("data-thread-id")
      ?? undefined;
    expect(threadId, "the real Turn must create a persistent native Thread").toBeTruthy();
    const geometry = await page!.evaluate(() => {
      const composer = document.querySelector(".composer-dock")!.getBoundingClientRect();
      const stage = document.querySelector(".conversation-stage")!.getBoundingClientRect();
      return {
        viewportHeight: window.innerHeight,
        composerTop: composer.top,
        composerBottom: composer.bottom,
        stageBottom: stage.bottom,
        bodyScrollHeight: document.body.scrollHeight,
      };
    });
    expect(Math.abs(geometry.composerBottom - geometry.viewportHeight)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.stageBottom - geometry.composerTop)).toBeLessThanOrEqual(1);
    expect(geometry.bodyScrollHeight).toBe(geometry.viewportHeight);
    console.info("[frontend-timing]", JSON.stringify({
      newChatLatencyMs,
      sendPresentationLatencyMs,
      emptyGeometry,
      geometry,
    }));
    await testInfo.attach("frontend-latency.json", {
      body: JSON.stringify({
        newChatLatencyMs,
        sendPresentationLatencyMs,
        emptyGeometry,
        geometry,
      }, null, 2),
      contentType: "application/json",
    });

    const interaction = page!.getByRole("region", { name: "需要审批" });
    await expect(interaction).toBeVisible({ timeout: 120_000 });
    await page!.screenshot({ path: testInfo.outputPath("interaction.png") });
    await interaction.getByRole("button", { name: "允许", exact: true }).click();
    await expect(interaction).toBeHidden();

    await expect(page!.locator(".message-agentMessage", { hasText: marker })).toBeVisible({
      timeout: 180_000,
    });
    await expect(page!.locator(".reasoning-item").first()).toBeVisible();
    await expect(page!.locator(".native-tool-commandExecution").last()).toBeVisible();
    await page!.screenshot({ path: testInfo.outputPath("completed-turn.png") });
  } finally {
    const pending = page!.getByRole("region", { name: "需要审批" });
    if (await pending.count()) {
      await pending.getByRole("button", { name: "取消并停止" }).click().catch(() => undefined);
    }
    if (threadId) {
      await localBackend.delete(`/v1/threads/${encodeURIComponent(threadId)}`);
    }
    await rm(probePath, { force: true });
  }
});

interface ProviderCatalog {
  modelProviders: Array<{ selectable: boolean; credentialStatus: string; models: unknown[] }>;
}

function hasSelectableModel(providers: ProviderCatalog): boolean {
  return providers.modelProviders.some((provider) => provider.selectable
    && ["verified", "managed", "environmentOverride"].includes(provider.credentialStatus)
    && provider.models.length > 0);
}
