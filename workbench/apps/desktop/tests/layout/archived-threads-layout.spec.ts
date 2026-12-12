import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

const archivedCssPath = new URL(
  "../../src/features/workspace/ArchivedThreadsPage.css",
  import.meta.url,
);
const navigationCssPath = new URL(
  "../../src/features/workspace/WorkspaceNavigation.css",
  import.meta.url,
);
const threadRowCssPath = new URL(
  "../../src/features/workspace/groups/ConversationThreadRow.css",
  import.meta.url,
);

for (const width of [980, 480]) {
  test(`archived rows scroll and contain timestamps at ${width}px`, async ({ page }) => {
    const [archivedCss, navigationCss, threadRowCss] = await Promise.all([
      readFile(archivedCssPath, "utf8"),
      readFile(navigationCssPath, "utf8"),
      readFile(threadRowCssPath, "utf8"),
    ]);
    const rows = Array.from({ length: 40 }, (_, index) => `
      <div class="thread-row group-thread-row" role="treeitem">
        <span class="thread-row-label">
          <span class="thread-row-title">归档任务 ${index}：这是一个需要在窄窗口中省略的很长标题</span>
          <time class="thread-relative-time">2026年8月21日 12:34</time>
        </span>
      </div>
    `).join("");

    await page.setViewportSize({ width, height: 680 });
    await page.setContent(`
      <style>
        * { box-sizing: border-box; }
        html, body { height: 100%; margin: 0; }
        :root { --cw-canvas: #fff; --cw-border: #ddd; }
        ${threadRowCss}
        ${navigationCss}
        ${archivedCss}
      </style>
      <main style="display:flex; flex-direction:column; height:600px; overflow:hidden">
        <section aria-label="已归档任务" class="archived-threads-page">
          <header><div><h1>已归档</h1><p>查看、恢复或永久删除已归档的任务。</p></div></header>
          <div class="archived-threads-list" role="tree">${rows}</div>
        </section>
      </main>
    `);

    const pageRegion = page.locator(".archived-threads-page");
    const before = await pageRegion.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
    }));
    expect(before.scrollHeight).toBeGreaterThan(before.clientHeight);
    await pageRegion.evaluate((element) => { element.scrollTop = 300; });
    expect(await pageRegion.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

    const row = await page.locator(".thread-row").first().boundingBox();
    const time = await page.locator(".thread-relative-time").first().boundingBox();
    expect(row).not.toBeNull();
    expect(time).not.toBeNull();
    expect(time!.y).toBeGreaterThanOrEqual(row!.y);
    expect(time!.y + time!.height).toBeLessThanOrEqual(row!.y + row!.height);
    expect(time!.x + time!.width).toBeLessThanOrEqual(row!.x + row!.width);
  });
}
