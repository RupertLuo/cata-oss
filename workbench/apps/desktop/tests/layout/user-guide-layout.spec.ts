import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

// Real browser geometry and keyboard behavior on synthetic UI; no business processes/data.
let server: ViteDevServer, url: string;
test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });
test.beforeAll(async () => {
  server = await createServer({ configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)), logLevel: "silent", server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  url = new URL("tests/layout/fixtures/user-guide.html", server.resolvedUrls!.local[0]).href;
});
test.afterAll(async () => { await server?.close(); });

for (const width of [1280, 800, 540]) test(`guide remains navigable and restores keyboard focus at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await page.goto(url);
  const trigger = page.getByRole("button", { name: "使用指引", exact: true });
  await page.getByRole("button", { name: "开始了解" }).click();
  await expect(page.getByRole("button", { name: "关闭使用指引" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "新用户入门" })).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "使用指引" });
  await expect(dialog).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(dialog.getByRole("button", { name: "关闭使用指引" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "我知道了" })).toBeFocused();
  await dialog.getByRole("button", { name: "订阅与推荐", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "从你的关注，建立每天的信息入口" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath(`guide-${width}.png`), fullPage: true });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(dialog.getByRole("button", { name: /自动化/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: "待办", exact: true }).click();
  await dialog.getByRole("button", { name: "打开待办", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("status")).toHaveText("todos");
});
