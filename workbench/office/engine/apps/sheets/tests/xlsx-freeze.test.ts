import { describe, expect, it } from 'vitest'

import { applyPageSetupState, parseFrozenPane } from '../src/gateway/xlsx-page-setup'

const SHEET_WITH_VIEW =
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews>' +
  '<sheetData/></worksheet>'

const SHEET_WITHOUT_VIEW =
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<sheetData/></worksheet>'

const SHEET_WITH_PANE =
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<sheetViews><sheetView tabSelected="1" workbookViewId="0">' +
  '<pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/>' +
  '<selection pane="bottomLeft" activeCell="A4" sqref="A4"/>' +
  '</sheetView></sheetViews><sheetData/></worksheet>'

describe('applyPageSetupState frozen panes', () => {
  it('imports standard frozen panes and preserves split panes opaquely', () => {
    expect(parseFrozenPane(SHEET_WITH_PANE)).toEqual({ rows: 3, columns: 0 })
    expect(parseFrozenPane(SHEET_WITHOUT_VIEW)).toBeUndefined()
    expect(parseFrozenPane(SHEET_WITH_PANE.replace('state="frozen"', 'state="split"'))).toEqual({
      rows: 0,
      columns: 0,
      persistence: { opaque: true },
    })
  })

  it.each([
    ['unknown pane attribute', SHEET_WITH_PANE.replace('<pane ', '<pane mystery="1" ')],
    [
      'inconsistent top-left cell',
      SHEET_WITH_PANE.replace('topLeftCell="A4"', 'topLeftCell="Z99"'),
    ],
    [
      'inconsistent active pane',
      SHEET_WITH_PANE.replace('activePane="bottomLeft"', 'activePane="topRight"'),
    ],
    [
      'unknown selection attribute',
      SHEET_WITH_PANE.replace('<selection ', '<selection mystery="1" '),
    ],
    ['inconsistent selection cell', SHEET_WITH_PANE.replace('activeCell="A4"', 'activeCell="B9"')],
  ] as const)('imports %s opaquely', (_label, xml) => {
    expect(parseFrozenPane(xml)).toEqual({
      rows: 0,
      columns: 0,
      persistence: { opaque: true },
    })
  })
  it('writes a frozen pane for rows only', () => {
    const xml = applyPageSetupState(SHEET_WITH_VIEW, {
      sheetName: 'Sheet1',
      frozenRows: 1,
      frozenColumns: 0,
    })
    expect(xml).toContain(
      '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>',
    )
    expect(xml).toContain('<sheetView tabSelected="1" workbookViewId="0">')
  })

  it('writes both splits with a bottomRight active pane', () => {
    const xml = applyPageSetupState(SHEET_WITH_VIEW, {
      sheetName: 'Sheet1',
      frozenRows: 2,
      frozenColumns: 3,
    })
    expect(xml).toContain(
      '<pane xSplit="3" ySplit="2" topLeftCell="D3" activePane="bottomRight" state="frozen"/>',
    )
    expect(xml).toContain('<selection pane="bottomRight" activeCell="D3" sqref="D3"/>')
  })

  it('creates the sheetViews section when missing', () => {
    const xml = applyPageSetupState(SHEET_WITHOUT_VIEW, {
      sheetName: 'Sheet1',
      frozenRows: 0,
      frozenColumns: 1,
    })
    expect(xml).toContain('<sheetViews><sheetView workbookViewId="0">')
    expect(xml).toContain(
      '<pane xSplit="1" topLeftCell="B1" activePane="topRight" state="frozen"/>',
    )
    expect(xml.indexOf('<sheetViews>')).toBeLessThan(xml.indexOf('<sheetData'))
  })

  it('replaces an existing pane and drops pane-scoped selections', () => {
    const xml = applyPageSetupState(SHEET_WITH_PANE, {
      sheetName: 'Sheet1',
      frozenRows: 1,
      frozenColumns: 0,
    })
    expect(xml).not.toContain('ySplit="3"')
    expect(xml).toContain('<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>')
    expect(xml).toContain('ySplit="1"')
  })

  it('removes the pane entirely on 0/0', () => {
    const xml = applyPageSetupState(SHEET_WITH_PANE, {
      sheetName: 'Sheet1',
      frozenRows: 0,
      frozenColumns: 0,
    })
    expect(xml).not.toContain('<pane')
    expect(xml).not.toContain('<selection')
    expect(xml).toContain('<sheetView tabSelected="1" workbookViewId="0">')
  })

  it('leaves the sheet untouched when 0/0 and no view exists', () => {
    const xml = applyPageSetupState(SHEET_WITHOUT_VIEW, {
      sheetName: 'Sheet1',
      frozenRows: 0,
      frozenColumns: 0,
    })
    expect(xml).toBe(SHEET_WITHOUT_VIEW)
  })
})
