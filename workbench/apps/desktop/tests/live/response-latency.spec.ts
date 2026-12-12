import { expect, test } from "../support/desktop-fixture";

test("ordinary Cata reply becomes visible without a ten-second stall", async ({ page, localBackend }, testInfo) => {
  const providers = await localBackend.get<ProviderCatalog>("/v1/providers");
  test.skip(!hasSelectableModel(providers), "requires one selectable live Provider model");

  await page.locator(".new-thread-button").click();
  await expect(page.locator(".conversation-workspace")).toHaveClass(/is-empty/);

  const picker = page.locator(".skill-picker");
  if (!(await picker.evaluate((node) => (node as HTMLDetailsElement).open))) {
    await picker.locator("summary").click();
  }
  while (await picker.locator('input[type="checkbox"]:checked').count()) {
    await picker.locator('input[type="checkbox"]:checked').first().uncheck();
  }
  expect(await picker.locator('input[type="checkbox"]:checked').count()).toBe(0);
  if (await picker.evaluate((node) => (node as HTMLDetailsElement).open)) {
    await picker.locator("summary").click();
  }
  await expect(picker.locator("summary")).toHaveText("Skill");

  const marker = `VISIBLE_RESULT_${Date.now()}`;
  const composer = page.getByLabel("发送消息");
  await composer.fill(`不要调用任何工具，只回复 ${marker}`);
  const send = page.getByRole("button", { name: "发送" });
  await expect(send).toBeEnabled();

  const start = performance.now();
  await send.click();
  await expect(page.getByTestId("optimistic-user-message")).toBeVisible();
  const presentationLatencyMs = performance.now() - start;
  await expect(page.locator(".message-agentMessage", { hasText: marker })).toBeVisible({
    timeout: 8_000,
  });
  await expect(page.locator(".turn-duration").last()).toContainText(/^Worked \d+:\d{2}$/);
  const visibleResultLatencyMs = performance.now() - start;

  expect(presentationLatencyMs).toBeLessThan(100);
  expect(visibleResultLatencyMs).toBeLessThan(8_000);
  console.info("[ordinary-reply-timing]", JSON.stringify({
    presentationLatencyMs,
    visibleResultLatencyMs,
  }));
  await page.screenshot({ path: testInfo.outputPath("ordinary-reply.png") });
});

interface ProviderCatalog {
  modelProviders: Array<{ selectable: boolean; credentialStatus: string; models: unknown[] }>;
}

function hasSelectableModel(providers: ProviderCatalog): boolean {
  return providers.modelProviders.some((provider) => provider.selectable
    && ["verified", "managed", "environmentOverride"].includes(provider.credentialStatus)
    && provider.models.length > 0);
}
