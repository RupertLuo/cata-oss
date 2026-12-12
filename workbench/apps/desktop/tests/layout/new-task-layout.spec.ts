// Renderer-only layout and draft injection: ephemeral Vite, no user data or backend.
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
let server: ViteDevServer;
let fixtureUrl: string;
test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });
test.beforeAll(async () => {
  server = await createServer({
    configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  fixtureUrl = new URL(
    "tests/layout/fixtures/new-task.html",
    server.resolvedUrls!.local[0],
  ).href;
});
test.afterAll(async () => {
  await server?.close();
});
for (const [width, height] of [
  [1440, 1000],
  [1100, 720],
  [760, 640],
]) {
  test(`task discovery and composer remain usable at ${width}×${height}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(fixtureUrl);
    await expect(
      page.getByRole("heading", { name: "今天让我帮你做点什么？" }),
    ).toBeVisible();
    const composer = page.locator(".composer textarea");
    await expect(composer).toBeVisible();
    const box = (await composer.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThan(height);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    const viewport = page.locator(".conversation-viewport");
    expect(
      await viewport.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    if (width >= 1100) {
      const pages = (await page
        .getByRole("group", { name: "选择展示场景" })
        .boundingBox())!;
      const dock = (await page.locator(".composer-dock").boundingBox())!;
      expect(pages.y + pages.height).toBeLessThanOrEqual(dock.y);
    }
    await page.screenshot({ path: test.info().outputPath("new-task.png") });
    for (const scenario of ["深度研究", "演示创作", "数据分析", "材料审阅"]) {
      await page.getByRole("button", { name: `查看${scenario}` }).click();
      if (width >= 1100) {
        const pages = (await page
          .getByRole("group", { name: "选择展示场景" })
          .boundingBox())!;
        const dock = (await page.locator(".composer-dock").boundingBox())!;
        expect(pages.y + pages.height, scenario).toBeLessThanOrEqual(dock.y);
      }
    }
    await page.getByRole("button", { name: "查看数据分析" }).click();
    await page.getByRole("button", { name: "试试数据分析" }).click();
    await expect(composer).toHaveValue(/请帮我分析一份数据表/);
    await expect(composer).toBeFocused();
    await expect(
      page.getByRole("heading", { name: "今天让我帮你做点什么？" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "撰写文档", exact: true }).click();
    await expect(composer).toHaveValue(/请帮我撰写一份结构清晰的专业文档/);
  });
}

test("dark appearance keeps showcase and draft readable", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  await page.goto(`${fixtureUrl}?dark`);
  await page.getByRole("button", { name: "查看演示创作" }).click();
  await expect(
    page.getByRole("button", { name: "试试制作 PPT" }),
  ).toBeVisible();
  await expect(page.locator(".new-task-artifact")).not.toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  await page.screenshot({ path: test.info().outputPath("new-task-dark.png") });
});
