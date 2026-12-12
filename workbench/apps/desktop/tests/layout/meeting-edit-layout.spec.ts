import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

const meetingCssPath = new URL(
  "../../src/features/meeting/minutes/meeting-files.css",
  import.meta.url,
);
const previewCssPath = new URL(
  "../../src/features/preview/document-preview.css",
  import.meta.url,
);

for (const width of [1_000, 600]) {
  test(`meeting edit keeps the preview inside its column at ${width}px`, async ({ page }) => {
    const [meetingCss, previewCss] = await Promise.all([
      readFile(meetingCssPath, "utf8"),
      readFile(previewCssPath, "utf8"),
    ]);
    await page.setViewportSize({ width: width + 40, height: 760 });
    await page.setContent(`
      <style>
        * { box-sizing: border-box; }
        html, body { margin: 0; }
        ${previewCss}
        ${meetingCss}
      </style>
      <main class="meeting-detail-pane is-preview" style="width:${width}px;height:720px">
        <section class="meeting-preview">
          <header><span>文件操作</span></header>
          <div class="meeting-preview-document">
            <div class="document-preview">
              <header style="width:900px">文档预览工具栏</header>
              <div style="width:900px;height:600px">文档页面</div>
            </div>
          </div>
        </section>
        <aside class="meeting-minute-edit-drawer">
          <header>AI 修改会议纪要</header>
          <div class="meeting-minute-edit-drawer-body">
            <label>修改要求<textarea></textarea></label>
          </div>
          <footer><button>取消</button><button>开始修改</button></footer>
        </aside>
      </main>
    `);

    const preview = await page.locator(".document-preview").boundingBox();
    const drawer = await page.locator(".meeting-minute-edit-drawer").boundingBox();
    expect(preview).not.toBeNull();
    expect(drawer).not.toBeNull();
    expect(preview!.x + preview!.width).toBeLessThanOrEqual(drawer!.x);
    await expect(page.getByRole("textbox", { name: "修改要求" })).toBeInViewport();
    await expect(page.getByRole("button", { name: "取消" })).toBeInViewport();
    await expect(page.getByRole("button", { name: "开始修改" })).toBeInViewport();
  });
}
