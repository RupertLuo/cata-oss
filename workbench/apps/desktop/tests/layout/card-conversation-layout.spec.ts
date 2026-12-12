// Browser UI regression: native card dragging, modal geometry, keyboard dismissal and focus.
// Owns synthetic fixture and ephemeral Vite server, without a backend or user data.
// Run: pnpm --dir apps/desktop exec playwright test --project=layout card-conversation-layout.spec.ts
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
    "tests/layout/fixtures/card-conversation.html",
    server.resolvedUrls!.local[0],
  ).href;
});
test.afterAll(async () => {
  await server?.close();
});
for (const width of [760, 1440]) {
  test(`card drag targets and conversation picker at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(fixtureUrl);
    const card = page.locator(".home-event");
    await card.dragTo(
      page.getByRole("button", { name: "新建对话", exact: true }),
    );
    await expect(page.getByTestId("result")).toContainText("new：");
    await card.dragTo(page.getByRole("button", { name: "已有对话" }));
    await expect(page.getByTestId("result")).toContainText("thread-0：");
    await card.click({ button: "right", position: { x: 10, y: 10 } });
    await page.getByRole("menuitem", { name: "发送到对话…" }).click();
    const dialog = page.getByRole("dialog", { name: "发送到对话" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("搜索目标对话")).toBeFocused();
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(900);
    await expect(dialog).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(dialog).toHaveCSS("opacity", "1");
    await expect(page.locator("[data-catalyst-dialog-viewport]")).toHaveCSS(
      "opacity",
      "1",
    );
    await expect(page.getByRole("menu", { name: "卡片操作" })).toBeHidden();
    await page.screenshot({
      path: test.info().outputPath("conversation-picker.png"),
    });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(card).toBeFocused();
  });
}

test("re-evaluated card consumers retain the mounted conversation provider", async ({
  page,
}) => {
  await page.goto(fixtureUrl);
  await page.getByRole("button", { name: "模拟卡片模块热更新" }).click();
  const card = page.getByTestId("refreshed-card");
  await expect(card).toHaveAttribute("draggable", "true", { timeout: 3000 });
  await card.dragTo(page.getByRole("button", { name: "已有对话" }));
  await expect(page.getByTestId("result")).toHaveText("thread-0：热更新卡片");
  await card.click({ button: "right" });
  await page.getByRole("menuitem", { name: "发送到对话…" }).click();
  const dialog = page.getByRole("dialog", { name: "发送到对话" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "新建对话", exact: true }).click();
  await expect(page.getByTestId("result")).toHaveText("new：热更新卡片");
});

test("card drags use a bounded single-line capsule beside the pointer", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const setDragImage = DataTransfer.prototype.setDragImage;
    DataTransfer.prototype.setDragImage = function (element, x, y) {
      const rect = element.getBoundingClientRect();
      const title = element.querySelector("strong");
      Object.assign(window, {
        cardDragPreview: {
          width: rect.width,
          height: rect.height,
          x,
          y,
          radius: getComputedStyle(element).borderRadius,
          whiteSpace: title && getComputedStyle(title).whiteSpace,
          overflow: title && getComputedStyle(title).textOverflow,
        },
      });
      const specimen = element.cloneNode(true) as HTMLElement;
      specimen.setAttribute("data-testid", "drag-preview-specimen");
      specimen.style.left = "32px";
      specimen.style.top = "680px";
      document.body.append(specimen);
      setDragImage.call(this, element, x, y);
    };
  });
  await page.setViewportSize({ width: 1000, height: 850 });
  await page.goto(fixtureUrl);
  await page
    .locator(".home-event")
    .dragTo(page.getByRole("button", { name: "已有对话" }));
  const preview = await page.evaluate(() =>
    Reflect.get(window, "cardDragPreview"),
  );
  expect(preview.width).toBeLessThanOrEqual(280);
  expect(preview.height).toBe(40);
  expect(preview.x).toBeLessThanOrEqual(20);
  expect(preview.y).toBeLessThanOrEqual(20);
  expect(preview.whiteSpace).toBe("nowrap");
  expect(preview.overflow).toBe("ellipsis");
  await expect(
    page.locator(".catalyst-transfer-drag-preview:not([data-testid])"),
  ).toHaveCount(0);
  await page
    .getByTestId("drag-preview-specimen")
    .screenshot({ path: test.info().outputPath("drag-capsule.png") });
  await expect(page.getByTestId("result")).toContainText("thread-0：");
});
