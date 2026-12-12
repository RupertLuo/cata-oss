import { expect, test } from "../support/desktop-fixture";

test("native web search lifecycle renders as a recognized compact activity", async ({ page, localBackend }, testInfo) => {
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
  if (await picker.evaluate((node) => (node as HTMLDetailsElement).open)) {
    await picker.locator("summary").click();
  }

  const marker = `SEARCH_CARD_OK_${Date.now()}`;
  await page.getByLabel("发送消息").fill(
    `必须调用 catalyst_web.run 的 search_query 搜索 NVIDIA investor relations；搜索完成后只回复 ${marker}。`,
  );
  await page.getByRole("button", { name: "发送" }).click();

  const search = page.locator(".search-item").first();
  await expect(search).toBeVisible({ timeout: 120_000 });
  await expect(search.locator(".activity-title")).toContainText(/搜索网页/);
  await expect(page.locator(".unknown-item")).toHaveCount(0);
  await expect(page.locator(".message-agentMessage", { hasText: marker })).toBeVisible({
    timeout: 180_000,
  });
  await expect(search).not.toHaveClass(/is-streaming/);
  await page.screenshot({ path: testInfo.outputPath("web-search-card.png") });
});

interface ProviderCatalog {
  modelProviders: Array<{ selectable: boolean; credentialStatus: string; models: unknown[] }>;
}

function hasSelectableModel(providers: ProviderCatalog): boolean {
  return providers.modelProviders.some((provider) => provider.selectable
    && ["verified", "managed", "environmentOverride"].includes(provider.credentialStatus)
    && provider.models.length > 0);
}
