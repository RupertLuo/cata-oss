import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

const previewCssPath = new URL("../../src/features/preview/document-preview.css", import.meta.url);

test("preview zoom input and dropdown render as one compact segmented control", async ({ page }) => {
  const previewCss = await readFile(previewCssPath, "utf8");
  await page.setContent(`
    <style>
      :root {
        --cw-accent: #2563eb;
        --cw-border: #cbd5e1;
        --cw-surface-subtle: #f1f5f9;
        --cw-text-muted: #64748b;
      }
      * { box-sizing: border-box; }
      ${previewCss}
    </style>
    <div class="document-preview-zoom">
      <div class="document-preview-zoom-control">
        <input aria-label="缩放比例" class="document-preview-zoom-input" value="100%" />
        <button aria-label="打开缩放选项" class="document-preview-zoom-trigger">⌄</button>
      </div>
    </div>
  `);

  const control = page.locator(".document-preview-zoom-control");
  await expect(control).toHaveCSS("display", "inline-flex");
  await expect(control).toHaveCSS("height", "28px");
  await expect(page.getByRole("textbox", { name: "缩放比例" })).toHaveCSS("width", "58px");
  await expect(page.getByRole("button", { name: "打开缩放选项" })).toHaveCSS("width", "24px");

  await page.getByRole("textbox", { name: "缩放比例" }).focus();
  await expect(control).not.toHaveCSS("box-shadow", "none");
});
