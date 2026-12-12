import { fileURLToPath } from "node:url";
import { expect, test, type Locator } from "@playwright/test";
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
  fixtureUrl = new URL("tests/layout/fixtures/source-menus.html", server.resolvedUrls!.local[0]).href;
});
test.afterAll(async () => { await server?.close(); });

for (const width of [760, 1440]) {
  test.describe(`${width}px`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width, height: 760 });
      await page.goto(fixtureUrl);
    });

    test("source menu has an opaque surface and full-width keyboard actions", async ({ page }) => {
      await page.getByRole("button", { name: "公众号文章" }).click({ button: "right" });
      const menu = page.getByRole("menu", { name: "保存到资料库" });
      await expect(menu).toBeVisible();
      await expect(menu).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      expect(await menu.evaluate((element) => parseFloat(getComputedStyle(element).borderRadius))).toBeGreaterThan(0);
      const readlist = menu.getByRole("menuitem", { name: "加入 Readlist" });
      expect((await readlist.boundingBox())!.height).toBeGreaterThanOrEqual(30);
      const favorite = menu.getByRole("menuitem", { name: "收藏", exact: true });
      await menu.screenshot({ path: test.info().outputPath("source-menu.png") });
      await readlist.focus();
      await page.keyboard.press("ArrowDown");
      await expect(favorite).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("action")).toHaveText("favorite");
      await expect(menu).toBeHidden();
    });

    test("file menu aligns grouped actions and only marks deletion as destructive", async ({ page }) => {
      await page.getByText("manifest.json", { exact: true }).click({ button: "right" });
      const menu = page.getByRole("menu", { name: "manifest.json 文件操作" });
      const open = menu.getByRole("menuitem", { name: "打开", exact: true });
      const favorite = menu.getByRole("menuitem", { name: "收藏", exact: true });
      const normalColor = await open.evaluate((element) => getComputedStyle(element).color);
      await expect(favorite).toHaveCSS("color", normalColor);
      await expect(menu.getByRole("menuitem", { name: "删除" })).not.toHaveCSS("color", normalColor);
      const openBox = (await open.boundingBox())!;
      for (const item of await menu.getByRole("menuitem").all()) {
        const box = (await item.boundingBox())!;
        expect(Math.abs(box.x - openBox.x)).toBeLessThan(1);
        expect(Math.abs(box.width - openBox.width)).toBeLessThan(1);
      }
      await menu.screenshot({ path: test.info().outputPath("file-menu.png") });
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
    });

    test("linked artifact without download fills the card and its right edge remains clickable", async ({ page }) => {
      const row = page.locator(".turn-artifact-row");
      const open = row.getByRole("button", { name: /预览产物/ });
      await expect(open).toBeVisible();
      await expect(row.getByRole("button", { name: /^下载/ })).toHaveCount(0);
      const rowBox = (await row.boundingBox())!;
      const openBox = (await open.boundingBox())!;
      expect(rowBox.width - openBox.width).toBeLessThanOrEqual(2);
      await open.hover();
      await row.screenshot({ path: test.info().outputPath("artifact-card.png") });
      await row.click({ position: { x: rowBox.width - 5, y: rowBox.height / 2 } });
      await expect(page.getByTestId("action")).toHaveText("preview");
    });

    test("deliverable file menu matches the file tree menu layout", async ({ page }) => {
      const styleOf = (locator: Locator) => locator.evaluate((element) => {
        const style = getComputedStyle(element);
        return `${style.fontSize} ${style.minHeight} ${style.paddingLeft}`;
      });
      await page.getByText("manifest.json", { exact: true }).click({ button: "right" });
      const treeMenu = page.getByRole("menu", { name: "manifest.json 文件操作" });
      const expectedItem = await styleOf(treeMenu.getByRole("menuitem", { name: "打开", exact: true }));
      const expectedLabel = await styleOf(treeMenu.getByText("保存到资料库", { exact: true }));
      await page.keyboard.press("Escape");
      await expect(treeMenu).toBeHidden();

      await page.locator(".turn-artifact-row").getByRole("button", { name: /^打开 / }).click({ button: "right" });
      const menu = page.getByRole("menu", { name: /\.pptx 文件操作$/ });
      await expect(menu.getByRole("menuitem", { name: "收藏", exact: true })).toBeVisible();
      expect(await styleOf(menu.getByText("保存到资料库", { exact: true }))).toBe(expectedLabel);
      for (const item of await menu.getByRole("menuitem").all()) expect(await styleOf(item)).toBe(expectedItem);
      const groups = menu.getByRole("group");
      await expect(groups).toHaveCount(3);
      for (const index of [1, 2]) await expect(groups.nth(index)).toHaveCSS("border-top-width", "1px");
      expect(await menu.evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(true);
      await menu.screenshot({ path: test.info().outputPath("deliverable-menu.png") });
    });
  });
}
