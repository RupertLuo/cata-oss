import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer, url: string;
test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });
test.beforeAll(async () => {
  server = await createServer({ configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)), logLevel: "silent", server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  url = new URL("tests/layout/fixtures/home-feed.html", server.resolvedUrls!.local[0]).href;
});
test.afterAll(async () => { await server?.close(); });
for (const width of [1440, 900, 540]) test(`event detail remains usable at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}?detail=0`);
  await expect(page.getByRole("heading", { name: "AI 总结" })).toBeVisible();
  await expect(page.getByRole("button", { name: "生成速读" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  if (width >= 900) expect((await page.getByRole("heading", { name: "相关报道 2" }).boundingBox())!.y).toBeLessThan(700);
  await page.screenshot({ path: test.info().outputPath("detail.png"), fullPage: true });
  await page.goto(`${url}?detail=1`);
  await expect(page.getByRole("heading", { name: "来源摘要" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "这件事意味着什么" })).toHaveCount(0);
  expect((await page.getByRole("heading", { name: "相关报道 2" }).boundingBox())!.y).toBeLessThan(650);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
});


for (const width of [1440, 540]) test(`live cover insertion preserves reading position at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await page.route("https://news.example/cover.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#527568"/></svg>' }));
  await page.goto(`${url}?media=1`);
  const pane = page.getByRole("region", { name: "配图测试信息流" });
  await expect(pane.locator(".home-source-background")).toHaveCount(24);
  await pane.evaluate(node => { node.scrollTop = 550; });
  const anchor = await pane.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    const heading = [...node.querySelectorAll("h3")].find(h => h.getBoundingClientRect().top > bounds.top && h.getBoundingClientRect().bottom < bounds.bottom)!;
    return { id: heading.closest("[data-feed-event-id]")!.getAttribute("data-feed-event-id"), top: heading.getBoundingClientRect().top };
  });
  // Keep focus/scroll in the reading pane while simulating a background data update.
  await page.getByRole("button", { name: "模拟后台补图" }).evaluate(node => (node as HTMLButtonElement).click());
  const heading = pane.locator(`[data-feed-event-id="${anchor.id}"] h3`);
  await expect(pane.locator(".home-source-background")).toHaveCount(0);
  await expect.poll(async () => Math.abs((await heading.boundingBox())!.y - anchor.top)).toBeLessThan(2);
  expect(await pane.locator("img").first().evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
  await page.screenshot({ path: test.info().outputPath("live-media.png") });
});
