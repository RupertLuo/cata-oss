import { describe, expect, it, vi } from 'vitest'
import { installWorkbookVisuals } from '../src/renderer/WorkbookVisuals'
import type { WorkbookVisualObject } from '../src/shared/desktop-api'

const anchor: WorkbookVisualObject['anchor'] = {
  kind: 'oneCell', fromRow: 16, fromColumn: 9,
  fromRowOffset: 19_050, fromColumnOffset: 9_525,
  toRow: 16, toColumn: 9, toRowOffset: 19_050, toColumnOffset: 9_525,
  widthEmu: 4_860_000, heightEmu: 3_060_000,
}
function install(input: WorkbookVisualObject['anchor']) {
  const worksheet = {
    getMaxRows: () => 200, getMaxColumns: () => 30,
    getRange: vi.fn(() => ({})),
    getColumnWidth: () => 113, getRowHeight: () => 16,
    addFloatDomToRange: vi.fn((_range: unknown, _config: unknown, _layout: unknown, _id: string) => ({ dispose() {} })),
  }
  const runtime = { univerAPI: {
    getActiveWorkbook: () => ({ getSheetBySheetId: () => worksheet }),
    registerComponent: vi.fn(() => ({ dispose() {} })),
  } }
  installWorkbookVisuals(runtime as unknown as Parameters<typeof installWorkbookVisuals>[0], {
    sessionId: 'synthetic-anchor-test', visuals: [{
      id: 'chart-1', sheetId: 'sheet-1', kind: 'chart', anchor: input,
      chart: { chartTypes: ['barChart'], title: 'Generic chart', series: [] },
    }],
  }, 'sheet-1')
  return worksheet.addFloatDomToRange.mock.calls[0]?.[2]
}

describe('native chart float layout', () => {
  it.each(['oneCell', 'absolute'] as const)('uses the actual %s extent instead of a single grid cell', (kind) => {
    const layout = install({ ...anchor, kind }) as Record<string, number>
    expect(layout.width).toBeCloseTo(510.2362204724)
    expect(layout.height).toBeCloseTo(321.2598425197)
    expect(layout).toMatchObject({ marginX: 1, marginY: 2 })
  })

  it('keeps small but positive physical extents instead of inflating them to a cell', () => {
    expect(install({ ...anchor, widthEmu: 19_050, heightEmu: 28_575 })).toEqual({
      width: 2, height: 3, marginX: 1, marginY: 2,
    })
  })

  it('retains actual row/column sizes and marker offsets for two-cell anchors', () => {
    expect(install({ ...anchor, kind: 'twoCell', toRow: 20, toColumn: 12, toRowOffset: 47_625, toColumnOffset: 28_575 })).toEqual({
      width: 341, height: 67, marginX: 1, marginY: 2,
    })
  })

  it('keeps the previous fallback for a degenerate marker-only anchor', () => {
    const { kind: _kind, widthEmu: _width, heightEmu: _height, ...markers } = anchor
    expect(install(markers)).toEqual({})
  })
})
