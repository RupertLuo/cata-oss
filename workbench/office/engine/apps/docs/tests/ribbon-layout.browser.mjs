// Real Chromium geometry regression; jsdom cannot detect squeezed ribbon groups.
// Run from the repository root:
// node --test office/engine/apps/docs/tests/ribbon-layout.browser.mjs
// Set PLAYWRIGHT_CHANNEL=chrome to use an installed Chrome instead of Playwright Chromium.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

test('embedded Word ribbon scrolls without overlapping commands or moving the document', async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('./fixtures/ribbon-layout.tsx', import.meta.url))],
    bundle: true,
    write: false,
    outfile: 'fixture.js',
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const css = await readFile(new URL('../src/renderer/styles.css', import.meta.url), 'utf8')
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.PLAYWRIGHT_CHANNEL || 'chromium',
  })
  try {
    const page = await browser.newPage({ viewport: { width: 600, height: 800 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('http://ribbon.test/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html lang="zh"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('http://ribbon.test/')
    await page.addStyleTag({ content: css })
    for (const file of bundle.outputFiles) {
      if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text })
      else await page.addScriptTag({ content: file.text })
    }
    const more = page.locator('.compact-more-button')
    await more.waitFor()
    await more.click()
    await page.locator('.table-ribbon-body').waitFor()
    for (const tab of ['表格布局', '表格设计']) {
      await page.locator('.ribbon-tabs').getByRole('button', { name: tab, exact: true }).click()
      for (const width of [600, 360, 800, 1280, 600]) {
        await more.click()
        await page.setViewportSize({ width, height: 800 })
        const documentTop = await page
          .getByTestId('document-surface')
          .evaluate((el) => el.getBoundingClientRect().top)
        await more.click()
        const geometry = await page.locator('.table-ribbon-body').evaluate((el) => {
          const groups = [...el.querySelectorAll('.table-tool-group')]
          return groups.flatMap((group) =>
            [...group.querySelectorAll('button, label')].flatMap((control) => {
              const box = control.getBoundingClientRect()
              const parent = group.getBoundingClientRect()
              if (!box.width || !box.height) return []
              return control.scrollWidth > control.clientWidth + 1 || box.right > parent.right + 1
                ? [
                    {
                      text: control.textContent,
                      width: box.width,
                      contentWidth: control.scrollWidth,
                      groupRight: parent.right,
                      right: box.right,
                    },
                  ]
                : []
            }),
          )
        })
        assert.deepEqual(geometry, [], `${tab}: commands must fit their groups at ${width}px`)
        const surface = page.locator('.compact-command-surface-body')
        // Use the same visible control as a mouse user, not a programmatic scroll.
        const next = surface.getByRole('button', { name: '向右滚动工具栏', includeHidden: true })
        if (await next.isVisible()) {
          for (let i = 0; i < 20 && (await next.isEnabled()); i++) await next.click()
        }
        const lastGroup = page.locator('.table-tool-group').last()
        const last = await lastGroup.boundingBox()
        const viewport = await surface.boundingBox()
        assert.ok(
          last.x + last.width <= viewport.x + viewport.width + 1,
          'last group reachable by horizontal scrolling',
        )
        assert.equal(
          await page
            .getByTestId('document-surface')
            .evaluate((el) => el.getBoundingClientRect().top),
          documentTop,
        )
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
        const previous = surface.getByRole('button', {
          name: '向左滚动工具栏',
          includeHidden: true,
        })
        if (await previous.isVisible()) {
          for (let i = 0; i < 20 && (await previous.isEnabled()); i++) await previous.click()
        }
      }
    }
    await page
      .locator('.ribbon-tabs')
      .getByRole('button', { name: '表格布局', exact: true })
      .click()
    if (process.env.RIBBON_SCREENSHOT)
      await page.screenshot({ path: process.env.RIBBON_SCREENSHOT })
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('.compact-command-surface-open').count(), 0)
    await expect(more).toBeFocused()
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
})
