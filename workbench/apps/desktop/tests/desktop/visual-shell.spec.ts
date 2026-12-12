import { expect, test } from "../support/desktop-fixture";

test("real desktop keeps the reference layout density", async ({ page }, testInfo) => {
  const rail = await page.locator(".navigation-rail").boundingBox();
  expect(rail).not.toBeNull();
  expect(rail!.width).toBeGreaterThanOrEqual(255);
  expect(rail!.width).toBeLessThanOrEqual(257);
  const workspace = page.locator(".conversation-workspace");
  if (await workspace.evaluate((node) => node.classList.contains("is-active"))) {
    const timeline = await page.locator(".conversation-timeline").boundingBox();
    const dock = await page.locator(".composer-dock").boundingBox();
    const contextUsage = page.getByLabel("上下文用量");
    expect(timeline).not.toBeNull();
    expect(dock).not.toBeNull();
    await expect(contextUsage).toBeVisible();
    await expect(contextUsage).toContainText("活动上下文");
    await expect(contextUsage).toContainText("完整窗口");
    await expect(contextUsage).toHaveAttribute("data-full-context-window", /^\d+$/);
    expect(timeline!.width).toBeGreaterThanOrEqual(767);
    expect(timeline!.width).toBeLessThanOrEqual(769);
    expect(dock!.width).toBeGreaterThanOrEqual(767);
    expect(dock!.width).toBeLessThanOrEqual(769);
  }
  const composerGeometry = await page.evaluate(() => {
    const form = document.querySelector(".composer")!.getBoundingClientRect();
    const textarea = document.querySelector(".composer textarea")!.getBoundingClientRect();
    const header = document.querySelector(".workbench-header")!.getBoundingClientRect();
    return {
      bodyScrollHeight: document.body.scrollHeight,
      formHeight: form.height,
      headerHeight: header.height,
      textareaHeight: textarea.height,
      viewportHeight: window.innerHeight,
    };
  });
  expect(composerGeometry.formHeight).toBeGreaterThanOrEqual(100);
  expect(composerGeometry.formHeight).toBeLessThanOrEqual(102);
  expect(composerGeometry.textareaHeight).toBe(44);
  expect(composerGeometry.headerHeight).toBeGreaterThanOrEqual(43);
  expect(composerGeometry.headerHeight).toBeLessThanOrEqual(45);
  expect(composerGeometry.bodyScrollHeight).toBe(composerGeometry.viewportHeight);
  const utilities = await page.locator(".workbench-utilities").boundingBox();
  expect(utilities).not.toBeNull();
  expect(utilities!.x + utilities!.width).toBeLessThanOrEqual(1700);
  await page.screenshot({ path: testInfo.outputPath("active-shell.png") });
});
