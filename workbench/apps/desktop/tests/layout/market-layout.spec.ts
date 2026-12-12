// Actual React market page rendered with a synthetic, isolated provider.
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
let server: ViteDevServer, url: string;
test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });
test.beforeAll(async () => {
  server = await createServer({
    configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  url = new URL(
    "tests/layout/fixtures/market.html",
    server.resolvedUrls!.local[0],
  ).href;
});
test.afterAll(async () => {
  await server?.close();
});
for (const width of [1440, 900, 540])
  test(`market workspace uses available space at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(url);
    await expect(page.getByRole("img", { name: /K线图/ })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    const panel = await page
      .getByRole("region", { name: "看盘" })
      .boundingBox();
    expect(panel?.width).toBe(width);
    await page.getByRole("button", { name: "贵州茅台 600519.SH" }).click();
    await expect(page.getByRole("img", { name: /价格单位CNY/ })).toBeVisible();
    await page.getByRole("button", { name: "周 K" }).click();
    await expect(page.getByRole("button", { name: "周 K" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.getByRole("button", { name: "腾讯控股 00700.HK" }).click();
    await page.getByRole("button", { name: "日 K" }).click();
    await page.getByRole("button", { name: "MACD", exact: true }).click();
    await expect(page.locator("[data-indicator=MA5]")).toHaveAttribute(
      "d",
      /M/,
    );
    await expect(page.locator("[data-indicator=DIF]")).toHaveAttribute(
      "d",
      /M/,
    );
    const chartBox=(await page.locator(".market-chart").boundingBox())!;
    const footerBox=(await page.locator(".market-data-note").boundingBox())!;
    expect(chartBox.y+chartBox.height).toBeLessThanOrEqual(footerBox.y);
    await page.getByRole("button", { name: "相关研报 1" }).click();
    await expect(page.getByRole("button", { name: /打开研报：腾讯控股/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({
      path: test.info().outputPath("market.png"),
      fullPage: true,
    });
  });
