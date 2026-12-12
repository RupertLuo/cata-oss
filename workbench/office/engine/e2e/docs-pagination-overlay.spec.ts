import { expect, test } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'
import { resolve } from 'node:path'

let server: ViteDevServer
let baseUrl: string

test.beforeAll(async () => {
  server = await createServer({
    root: resolve(__dirname, '..'),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  baseUrl = server.resolvedUrls?.local[0] ?? server.resolvedUrls!.network[0]
})

test.afterAll(async () => {
  await server.close()
})

for (const kind of ['cut', 'table'] as const) {
  test(`${kind} overlay uses paper geometry without widening the scroller`, async ({ page }) => {
    await page.goto(`${baseUrl}e2e/fixtures/docs-pagination-overlay.html`)
    await page.waitForFunction(
      () => (window as unknown as { overlayFixtureReady?: boolean }).overlayFixtureReady,
      undefined,
      { timeout: 10_000 },
    )
    const beforeScrollWidth = await page.evaluate(
      (fixtureKind) =>
        (
          window as unknown as {
            mountOverlayFixture: (kind: 'cut' | 'table') => number
          }
        ).mountOverlayFixture(fixtureKind),
      kind,
    )

    const geometry = await page.evaluate(() => {
      const rect = (selector: string) =>
        document.querySelector<HTMLElement>(selector)!.getBoundingClientRect()
      const paper = rect('#paper')
      const overlay = rect('.page-gap-paper-overlay')
      const notes = rect('.page-gap-notes')
      const footer = rect('.page-hf-footer')
      const header = rect('.page-hf-header')
      const bands = Array.from(
        document.querySelectorAll<HTMLElement>('.page-gap-paper-overlay .page-gap-band'),
      )
      return {
        productionStyleLoaded: Array.from(document.styleSheets).some((sheet) =>
          sheet.href?.includes('/apps/docs/src/renderer/styles.css'),
        ),
        paper: { left: paper.left, right: paper.right, width: paper.width },
        overlay: { left: overlay.left, right: overlay.right, width: overlay.width },
        centers: {
          paper: (paper.left + paper.right) / 2,
          notes: (notes.left + notes.right) / 2,
          footer: (footer.left + footer.right) / 2,
          header: (header.left + header.right) / 2,
        },
        bandTops: bands.map((band) => Number.parseFloat(band.style.top)),
        scrollWidth: document.querySelector<HTMLElement>('#scroller')!.scrollWidth,
        marker: {
          tag: document.querySelector<HTMLElement>('#marker')!.tagName,
          parentTag: document.querySelector<HTMLElement>('#marker')!.parentElement!.tagName,
          childTags: Array.from(document.querySelector<HTMLElement>('#marker')!.children).map(
            (child) => child.tagName,
          ),
        },
        overlayParent: document.querySelector('.page-gap-paper-overlay')!.parentElement!.className,
        overlayPosition: getComputedStyle(
          document.querySelector<HTMLElement>('.page-gap-paper-overlay')!,
        ).position,
      }
    })

    expect(geometry.productionStyleLoaded).toBe(true)
    expect(geometry.overlayPosition).toBe('absolute')
    expect(geometry.overlay.left).toBeCloseTo(geometry.paper.left, 3)
    expect(geometry.overlay.right).toBeCloseTo(geometry.paper.right, 3)
    expect(geometry.overlay.width).toBeCloseTo(geometry.paper.width, 3)
    // Chromium rounds zoomed layout coordinates to 1/128 CSS px.
    expect(geometry.centers.notes).toBeCloseTo(geometry.centers.paper, 1)
    expect(geometry.centers.footer).toBeCloseTo(geometry.centers.paper, 1)
    expect(geometry.centers.header).toBeCloseTo(geometry.centers.paper, 1)
    expect(geometry.bandTops).toEqual([400, 1228, 2156])
    expect(geometry.scrollWidth).toBe(beforeScrollWidth)
    expect(geometry.marker).toEqual(
      kind === 'cut'
        ? { tag: 'SPAN', parentTag: 'P', childTags: [] }
        : { tag: 'TR', parentTag: 'TBODY', childTags: ['TD'] },
    )
    expect(geometry.overlayParent).toBe('page-gap-overlay-host')

    await page.evaluate(() =>
      (window as unknown as { clearOverlayFixture: () => void }).clearOverlayFixture(),
    )
    await expect(page.locator('.page-gap-overlay-host')).toHaveCount(0)
  })
}

test('direct inline gap stays inside the physical paper', async ({ page }) => {
  await page.goto(`${baseUrl}e2e/fixtures/docs-pagination-overlay.html`)
  await page.waitForFunction(
    () => (window as unknown as { overlayFixtureReady?: boolean }).overlayFixtureReady,
  )
  const before = await page.evaluate(() =>
    (
      window as unknown as {
        mountInlineGapFixture: () => number
      }
    ).mountInlineGapFixture(),
  )
  const geometry = await page.evaluate(() => {
    const paper = document.querySelector<HTMLElement>('#paper')!.getBoundingClientRect()
    const gap = document
      .querySelector<HTMLElement>('.page-gap-inline:not(.page-gap-cut):not(.page-gap-table)')!
      .getBoundingClientRect()
    return {
      paper: { left: paper.left, right: paper.right },
      gap: { left: gap.left, right: gap.right },
      scrollWidth: document.querySelector<HTMLElement>('#scroller')!.scrollWidth,
    }
  })

  expect(Math.abs(geometry.gap.left - geometry.paper.left)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.gap.right - geometry.paper.right)).toBeLessThanOrEqual(1)
  expect(geometry.scrollWidth).toBe(before)
})

test('direct inline gap ends a justified line without stretching its text', async ({ page }) => {
  await page.goto(`${baseUrl}e2e/fixtures/docs-pagination-overlay.html`)
  await page.waitForFunction(
    () => (window as unknown as { overlayFixtureReady?: boolean }).overlayFixtureReady,
  )

  const geometry = await page.evaluate(() =>
    (
      window as unknown as {
        mountJustifiedInlineGapFixture: () => {
          lineWidth: number
          baselineLineWidth: number
          availableWidth: number
          gapHeight: number
        }
      }
    ).mountJustifiedInlineGapFixture(),
  )

  expect(geometry.lineWidth).toBeCloseTo(geometry.baselineLineWidth, 1)
  expect(geometry.gapHeight).toBeGreaterThan(0)
})

for (const zoom of [1, 0.8]) {
  test(`far overlay stays aligned with its marker at ${zoom * 100}% zoom`, async ({ page }) => {
    await page.goto(`${baseUrl}e2e/fixtures/docs-pagination-overlay.html`)
    await page.waitForFunction(
      () => (window as unknown as { overlayFixtureReady?: boolean }).overlayFixtureReady,
    )

    const result = await page.evaluate((fixtureZoom) =>
      (
        window as unknown as {
          measureFarOverlayAlignment: (zoom: number) => {
            initial: { markerTop: number; overlayTop: number }
            normalized: { markerTop: number; overlayTop: number }
          }
        }
      ).measureFarOverlayAlignment(fixtureZoom),
      zoom,
    )

    expect(Math.abs(result.initial.overlayTop - result.initial.markerTop)).toBeLessThanOrEqual(1)
    expect(Math.abs(result.normalized.overlayTop - result.normalized.markerTop)).toBeLessThanOrEqual(
      1,
    )
  })
}

test('production print CSS hides only the canvas overlay host', async ({ page }) => {
  await page.goto(`${baseUrl}e2e/fixtures/docs-pagination-overlay.html`)
  await page.waitForFunction(
    () => (window as unknown as { overlayFixtureReady?: boolean }).overlayFixtureReady,
    undefined,
    { timeout: 10_000 },
  )
  await page.evaluate(() =>
    (
      window as unknown as {
        mountOverlayFixture: (kind: 'cut' | 'table') => number
      }
    ).mountOverlayFixture('cut'),
  )
  await page.emulateMedia({ media: 'print' })

  const display = await page.evaluate(() => {
    const paper = document.querySelector<HTMLElement>('#paper')!
    const bodyText = document.querySelector<HTMLElement>('#print-body-text')
    const textRect = bodyText?.getBoundingClientRect()
    return {
      host: getComputedStyle(document.querySelector<HTMLElement>('.page-gap-overlay-host')!)
        .display,
      paper: getComputedStyle(paper).display,
      paperMinHeight: Number.parseFloat(getComputedStyle(paper).minHeight),
      body: getComputedStyle(document.body).display,
      bodyText:
        bodyText && textRect
          ? {
              display: getComputedStyle(bodyText).display,
              visibility: getComputedStyle(bodyText).visibility,
              width: textRect.width,
              height: textRect.height,
            }
          : null,
    }
  })

  expect(display.host).toBe('none')
  expect(display.paper).not.toBe('none')
  expect(display.paperMinHeight).toBeGreaterThanOrEqual(1056)
  expect(display.body).not.toBe('none')
  expect(display.bodyText).not.toBeNull()
  expect(display.bodyText?.display).not.toBe('none')
  expect(display.bodyText?.visibility).toBe('visible')
  expect(display.bodyText?.width ?? 0).toBeGreaterThan(0)
  expect(display.bodyText?.height ?? 0).toBeGreaterThan(0)
})

test('repeated table header and mask follow the real indented table geometry', async ({ page }) => {
  await page.goto(`${baseUrl}e2e/fixtures/docs-pagination-overlay.html`)
  await page.waitForFunction(
    () => (window as unknown as { overlayFixtureReady?: boolean }).overlayFixtureReady,
    undefined,
    { timeout: 10_000 },
  )
  const beforeScrollWidth = await page.evaluate(() =>
    (
      window as unknown as {
        mountTableHeaderFixture: () => number
      }
    ).mountTableHeaderFixture(),
  )

  const geometry = await page.evaluate(() => {
    const rect = (selector: string) =>
      document.querySelector<HTMLElement>(selector)!.getBoundingClientRect()
    const paper = rect('#paper')
    const table = rect('#source-table')
    const overlay = rect('.page-gap-paper-overlay')
    const surface = rect('.page-gap-paper-surface')
    const mask = rect('.page-gap-table-mask')
    const band = rect('.page-gap-band')
    const header = rect('.page-gap-table-header')
    const marker = rect('#marker')
    const headerStyle = getComputedStyle(
      document.querySelector<HTMLElement>('.page-gap-table-header')!,
    )
    const sourceHeaderStyle = getComputedStyle(document.querySelector<HTMLElement>('#header-cell')!)
    const cloneHeaderStyle = getComputedStyle(
      document.querySelector<HTMLElement>('.page-gap-table-header td')!,
    )
    const sourceParagraphStyle = getComputedStyle(
      document.querySelector<HTMLElement>('#header-cell p')!,
    )
    const cloneParagraph = document.querySelector<HTMLElement>('.page-gap-table-header p')!
    const cloneParagraphStyle = getComputedStyle(cloneParagraph)
    const cloneParagraphRect = cloneParagraph.getBoundingClientRect()
    const sourceColumnWidths = ['#narrow-cell', '#middle-cell', '#body-cell'].map(
      (selector) =>
        rect(selector).width /
        (paper.width / document.querySelector<HTMLElement>('#paper')!.offsetWidth),
    )
    return {
      scale: paper.width / document.querySelector<HTMLElement>('#paper')!.offsetWidth,
      table,
      overlay,
      surface,
      mask,
      band,
      header,
      headerBottom: header.bottom,
      headerVisualBottom: Math.max(header.bottom, cloneParagraphRect.bottom),
      overlayBottom: overlay.bottom,
      bodyTop: rect('#content-row').top,
      marker,
      sourceRows: document.querySelectorAll('#source-table tr:not(.page-gap-table)').length,
      sourceText: document.querySelector('#content-row')?.textContent,
      clonedRows: document.querySelectorAll('.page-gap-table-header tr').length,
      headerPointerEvents: headerStyle.pointerEvents,
      headerZIndex: headerStyle.zIndex,
      sourceTypography: {
        family: sourceHeaderStyle.fontFamily,
        size: sourceHeaderStyle.fontSize,
        lineHeight: sourceHeaderStyle.lineHeight,
        color: sourceHeaderStyle.color,
      },
      cloneTypography: {
        family: cloneHeaderStyle.fontFamily,
        size: cloneHeaderStyle.fontSize,
        lineHeight: cloneHeaderStyle.lineHeight,
        color: cloneHeaderStyle.color,
      },
      sourceParagraph: {
        family: sourceParagraphStyle.fontFamily,
        marginTop: sourceParagraphStyle.marginTop,
        marginBottom: sourceParagraphStyle.marginBottom,
      },
      cloneParagraph: {
        family: cloneParagraphStyle.fontFamily,
        marginTop: cloneParagraphStyle.marginTop,
        marginBottom: cloneParagraphStyle.marginBottom,
      },
      sourceHeaderHeight: rect('#header-row').height,
      cloneHeaderHeight: rect('.page-gap-table-header').height,
      sourceHeaderRowSpan: document.querySelector<HTMLTableCellElement>('#header-cell')!.rowSpan,
      cloneHeaderRowSpan: document.querySelector<HTMLTableCellElement>('.page-gap-table-header td')!
        .rowSpan,
      sourceHeaderCellWidth: rect('#header-cell').width,
      cloneHeaderCellWidth: rect('.page-gap-table-header td').width,
      sourceColumnWidths,
      cloneColumnWidths: Array.from(
        document.querySelectorAll<HTMLTableColElement>('.page-gap-table-header col'),
        (column) => Number.parseFloat(column.style.width),
      ),
      scrollWidth: document.querySelector<HTMLElement>('#scroller')!.scrollWidth,
    }
  })

  expect(geometry.header.left).toBeCloseTo(geometry.table.left, 3)
  expect(geometry.header.right).toBeCloseTo(geometry.table.right, 3)
  expect(geometry.mask.left).toBeCloseTo(geometry.table.left - 2 * geometry.scale, 1)
  expect(geometry.mask.right).toBeCloseTo(geometry.table.right + 2 * geometry.scale, 1)
  expect(geometry.mask.top).toBeCloseTo(geometry.overlay.top, 3)
  expect(geometry.mask.bottom).toBeCloseTo(geometry.band.top, 3)
  const baseGapHeight = 240 + 160 + 28 + 800 + 28 + 900 + 28 + 96
  expect(geometry.surface.height).toBeCloseTo(baseGapHeight * geometry.scale, 1)
  expect(geometry.header.top).toBeCloseTo(geometry.surface.bottom, 1)
  expect(geometry.cloneHeaderHeight).toBeCloseTo(geometry.sourceHeaderHeight, 1)
  expect(geometry.headerVisualBottom).toBeLessThanOrEqual(geometry.overlayBottom + 1)
  expect(geometry.bodyTop).toBeGreaterThanOrEqual(geometry.headerVisualBottom - 1)
  expect(geometry.marker.height).toBeCloseTo(
    geometry.surface.height + geometry.sourceHeaderHeight,
    1,
  )
  expect(geometry.sourceRows).toBe(2)
  expect(geometry.sourceText).toContain('Visible report body')
  expect(geometry.clonedRows).toBe(1)
  expect(geometry.sourceHeaderRowSpan).toBe(0)
  expect(geometry.cloneHeaderRowSpan).toBe(1)
  expect(geometry.cloneHeaderCellWidth).toBeCloseTo(geometry.sourceHeaderCellWidth, 1)
  expect(geometry.headerPointerEvents).toBe('none')
  expect(Number.parseInt(geometry.headerZIndex, 10)).toBeGreaterThan(0)
  expect(geometry.cloneTypography).toEqual(geometry.sourceTypography)
  expect(geometry.cloneParagraph).toEqual(geometry.sourceParagraph)
  expect(geometry.cloneColumnWidths).toHaveLength(3)
  expect(geometry.cloneColumnWidths[0]).toBeCloseTo(geometry.sourceColumnWidths[0], 1)
  expect(geometry.cloneColumnWidths[1]).toBeCloseTo(geometry.sourceColumnWidths[1], 1)
  expect(geometry.cloneColumnWidths[2]).toBeCloseTo(geometry.sourceColumnWidths[2], 1)
  expect(
    geometry.cloneColumnWidths[0] + geometry.cloneColumnWidths[1] + geometry.cloneColumnWidths[2],
  ).toBeCloseTo(280, 1)
  expect(geometry.scrollWidth).toBe(beforeScrollWidth)
})
