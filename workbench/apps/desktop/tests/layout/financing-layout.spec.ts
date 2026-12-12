import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
let server: ViteDevServer, url: string;
test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });
test.beforeAll(async () => {
  server = await createServer({ configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)), logLevel: "silent", server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen(); url = new URL("tests/layout/fixtures/financing.html", server.resolvedUrls!.local[0]).href;
});
test.afterAll(async () => { await server?.close(); });
for (const width of [1440, 900, 540]) test(`financing layout and details at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(url);
  const company = page.getByRole("button", { name: "查看示例半导体融资详情", exact: true });
  await expect(company).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  const list = await page.getByRole("region", { name: "融资事件列表" }).boundingBox();
  expect(list!.height).toBeGreaterThan(350);
  await company.click();
  if (width < 1080) {
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByRole("button", { name: "基于此新建任务" })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("financing-detail.png") });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(company).toBeFocused();
  } else {
    await expect(page.getByRole("complementary", { name: "融资详情" })).toBeVisible();
    await page.getByRole("button", { name: "查看公司融资记录" }).click();
    await expect(page.locator(".financing-history-row")).toHaveCount(3);
  }
  await page.screenshot({ path: test.info().outputPath("financing.png"), fullPage: true });
});
