import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
let server: ViteDevServer;
let fixtureUrl: string;
test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });
test.beforeAll(async () => {
  server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  const base = server.resolvedUrls?.local[0];
  if (!base) throw new Error("Library fixture did not start");
  fixtureUrl = new URL("tests/layout/fixtures/library.html", base).href;
});
test.afterAll(async () => {
  await server?.close();
});
test("workspace tabs stay on one line at the minimum sidebar width", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${fixtureUrl}?sidebar`);
  const resize = page.getByRole("separator", { name: "调整文件树宽度" });
  await resize.focus();
  await page.keyboard.press("Home");
  await expect(resize).toHaveAttribute("aria-valuenow", "220");
  const tabs = page.getByRole("tablist", { name: "工作区视图" });
  const library = tabs.getByRole("tab", { name: "资料库", exact: true });
  await library.click();
  await expect(page.getByPlaceholder("搜索标题或来源")).toBeVisible();
  for (const tab of await tabs.getByRole("tab").all()) {
    expect(await tab.evaluate((element) => {
      const text = document.createRange();
      text.selectNodeContents(element);
      const lines = Array.from(text.getClientRects());
      const bounds = element.getBoundingClientRect();
      return lines.length === 1 && lines[0].left >= bounds.left && lines[0].right <= bounds.right;
    })).toBe(true);
  }
  const header = page.locator(".workspace-explorer-header");
  expect(await header.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  const actions = await page.locator(".workspace-explorer-actions").boundingBox();
  const tabBounds = await tabs.boundingBox();
  expect(tabBounds!.x + tabBounds!.width).toBeLessThanOrEqual(actions!.x);
  await expect(page.getByRole("button", { name: "关闭工作区", exact: true })).toBeVisible();
  await tabs.getByRole("tab", { name: "文件", exact: true }).click();
  await expect(page.getByText("暂无可用文件目录")).toBeVisible();
});
test("sidebar library fills the workspace width for readlist, favorites and empty results", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${fixtureUrl}?sidebar`);
  const resize = page.getByRole("separator", { name: "调整文件树宽度" });
  await resize.focus();
  await page.keyboard.press("End");
  await page.getByRole("tablist", { name: "工作区视图" }).getByRole("tab", { name: "资料库", exact: true }).click();
  const fillsBody = () => page.evaluate(() =>
    document.querySelector(".library-view")!.getBoundingClientRect().width
      === document.querySelector(".workspace-explorer-body")!.getBoundingClientRect().width);
  const lists = page.getByRole("tablist", { name: "对话资料库视图" });
  expect(await fillsBody()).toBe(true);
  await lists.getByRole("tab", { name: /收藏/ }).click();
  expect(await fillsBody()).toBe(true);
  await page.getByPlaceholder("搜索标题或来源").fill("不存在的资料");
  await expect(page.getByText("没有符合条件的资料")).toBeVisible();
  expect(await fillsBody()).toBe(true);
});
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 760, height: 540 },
]) {
  test(`library preview and confirmation remain usable at ${viewport.width}px`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize(viewport);
    await page.goto(fixtureUrl);
    const list = page.locator(".library-main");
    const width = await list.evaluate(
      (element) => element.getBoundingClientRect().width,
    );
    await page.locator(".library-title").first().click();
    await expect(
      page.getByRole("complementary", { name: "资料预览" }),
    ).toBeVisible();
    if (viewport.width < 980)
      expect(
        await list.evaluate((element) => element.getBoundingClientRect().width),
      ).toBe(width);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page
      .getByRole("button", { name: "关闭资料预览", exact: true })
      .click();
    await page.getByRole("checkbox", { name: "选择全部资料" }).check();
    await page.getByRole("button", { name: "批量移出", exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "取消", exact: true }),
    ).toBeFocused();
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      expect(
        await dialog.evaluate((element) =>
          element.contains(document.activeElement),
        ),
      ).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expect(errors).toEqual([]);
  });
}
