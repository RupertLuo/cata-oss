// PLAYWRIGHT_CHANNEL=chrome node --test office/engine/tests/ribbon-overflow.browser.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

async function toEdge(row, direction) {
  const viewport = row.locator('.ribbon-scroll-viewport')
  const arrow = row.getByRole('button', {
    name: direction > 0 ? '向右滚动工具栏' : '向左滚动工具栏',
    exact: true,
  })
  for (let step = 0; step < 30; step++) {
    const remaining = await viewport.evaluate(
      (el, dir) => (dir > 0 ? el.scrollWidth - el.clientWidth - el.scrollLeft : el.scrollLeft),
      direction,
    )
    if (remaining <= 1) break
    await expect(arrow).toBeVisible()
    await expect(arrow).toBeEnabled()
    await arrow.click()
  }
  const remaining = await viewport.evaluate(
    (el, dir) => (dir > 0 ? el.scrollWidth - el.clientWidth - el.scrollLeft : el.scrollLeft),
    direction,
  )
  assert.ok(remaining <= 1, 'visible arrow must reach the requested edge')
  if (await arrow.isVisible()) await expect(arrow).toBeDisabled()
}

for (const [app, tabs] of [
  ['docs', ['视图', '表格布局', '表格设计']],
  ['sheets', ['视图', '开始', '公式']],
  ['slides', ['视图', '开始', '插入']],
]) {
  test(`${app}: mouse-accessible ribbon overflow, tab switches and resizing`, async () => {
    const base = new URL(`../apps/${app}/`, import.meta.url)
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL('tests/fixtures/ribbon-layout.tsx', base))],
      bundle: true,
      write: false,
      outfile: 'fixture.js',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    const browser = await chromium.launch({
      headless: true,
      channel: process.env.PLAYWRIGHT_CHANNEL || 'chromium',
    })
    try {
      const page = await browser.newPage({ viewport: { width: 600, height: 800 } })
      page.setDefaultTimeout(5000)
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.route('http://ribbon.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html lang="zh"><body><div id="root"></div></body></html>',
        }),
      )
      await page.goto('http://ribbon.test/?mode=tab')
      await page.addStyleTag({
        content: await readFile(new URL('src/renderer/styles.css', base), 'utf8'),
      })
      for (const file of bundle.outputFiles) {
        if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text })
        else await page.addScriptTag({ content: file.text })
      }
      const more = page.locator(
        app === 'sheets'
          ? '[aria-controls="sheets-workbench-command-surface"]'
          : '.compact-more-button',
      )
      await more.click()
      const tabRow = page.locator('.ribbon-tabs.ribbon-scroll-row')
      for (const width of [360, 600, 1280, 600]) {
        await more.click()
        await page.setViewportSize({ width, height: 800 })
        const before = await page.getByTestId('document-surface').boundingBox()
        await more.click()
        for (const tab of tabs) {
          // Exercise tab overflow too: reveal the target using arrows only.
          await toEdge(tabRow, -1)
          const target = tabRow.getByRole('button', { name: tab, exact: true })
          for (let step = 0; step < 20; step++) {
            const targetBox = await target.boundingBox()
            const viewBox = await tabRow.locator('.ribbon-scroll-viewport').boundingBox()
            if (
              targetBox.x >= viewBox.x - 1 &&
              targetBox.x + targetBox.width <= viewBox.x + viewBox.width + 1
            )
              break
            await tabRow.getByRole('button', { name: '向右滚动工具栏', exact: true }).click()
          }
          await target.click()
          const row = page.locator(
            app === 'sheets' ? '.ribbon.ribbon-scroll-row' : '.ribbon-body.ribbon-scroll-row',
          )
          await toEdge(row, 1)
          const contentBox = await row.locator('.ribbon-scroll-content').boundingBox()
          const viewBox = await row.locator('.ribbon-scroll-viewport').boundingBox()
          assert.ok(
            contentBox.x + contentBox.width <= viewBox.x + viewBox.width + 1,
            'rightmost commands must be inside the visible viewport',
          )
          await row
            .locator('.ribbon-scroll-content button:visible:not(:disabled)')
            .last()
            .click({ trial: true })
          await toEdge(row, -1)
          const arrowStyles = await row.locator('.ribbon-scroll-button').evaluateAll((buttons) =>
            buttons.map((button) => ({
              height: button.getBoundingClientRect().height,
              disabled: button.disabled,
              visibility: getComputedStyle(button).visibility,
            })),
          )
          for (const arrow of arrowStyles) {
            assert.ok(arrow.height <= 28, 'overflow arrows must not become full-height slabs')
            if (arrow.disabled) assert.equal(arrow.visibility, 'hidden')
          }
          assert.deepEqual(
            await page.getByTestId('document-surface').boundingBox(),
            before,
            'More and tab switches must not resize the document',
          )
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
        }
      }
      // With ample room, arrows disappear instead of remaining stuck after resize.
      await page.setViewportSize({ width: 3000, height: 800 })
      await expect(page.locator('.ribbon-scroll-button:visible')).toHaveCount(0)
      await page.setViewportSize({ width: 600, height: 800 })
      if (process.env.RIBBON_SCREENSHOT_DIR)
        await page.screenshot({ path: `${process.env.RIBBON_SCREENSHOT_DIR}/${app}-ribbon.png` })
      await page.keyboard.press('Escape')
      await expect(more).toBeFocused()
      assert.deepEqual(errors, [])
    } finally {
      await browser.close()
    }
  })
}
