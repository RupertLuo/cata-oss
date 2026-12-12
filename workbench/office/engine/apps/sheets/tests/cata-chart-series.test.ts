import { describe, expect, it } from 'vitest'
import { parseCataChartType } from '../src/domain/cata-chart-types'
import { buildCataChartSeries } from '../src/domain/cata-chart-series'
import type { CellState, WorksheetState } from '../src/domain/workbook.types'

function sheet(
  rows: readonly (readonly (CellState['value'] | CellState)[])[],
  name = "Q1 O'Brien",
  extra: Partial<WorksheetState> = {},
): WorksheetState {
  const cells: Record<string, CellState> = {}
  for (const [row, values] of rows.entries()) {
    for (const [column, value] of values.entries()) {
      const address = `${String.fromCharCode(65 + column)}${row + 1}`
      cells[address] =
        value !== null && typeof value === 'object' ? value : { value: value as CellState['value'] }
    }
  }
  return { id: 'sheet-1', name, cells, ...extra }
}

const range = { startRow: 0, startColumn: 0, endRow: 2, endColumn: 2 }

describe('Cata chart data-range series construction', () => {
  it('builds column series with escaped absolute source references and stored decisions', () => {
    const built = buildCataChartSeries(
      sheet([
        ['Month', '收入', '利润'],
        ['一月', 12, 3],
        ['二月', 18, 5],
      ]),
      range,
      parseCataChartType('clusteredColumn'),
      { firstRowAsHeader: true, firstColumnAsCategory: true, useColumnAsSeries: true },
    )
    expect(built).toMatchObject({
      firstRowAsHeader: true,
      firstColumnAsCategory: true,
      useColumnAsSeries: true,
      sourceReference: "'Q1 O''Brien'!$A$1:$C$3",
      series: [
        {
          name: '收入',
          categories: ['一月', '二月'],
          values: [12, 18],
          categoriesRef: "'Q1 O''Brien'!$A$2:$A$3",
          valuesRef: "'Q1 O''Brien'!$B$2:$B$3",
        },
        { name: '利润', categories: ['一月', '二月'], values: [3, 5] },
      ],
    })
  })

  it('builds row series and accepts formula cells only through numeric cached values', () => {
    const built = buildCataChartSeries(
      sheet([
        ['Series', 'Jan', 'Feb'],
        ['收入', { value: null, formula: '=1+1', formulaCachedValue: 2 }, 3],
        ['利润', 4, 5],
      ]),
      range,
      parseCataChartType('line'),
      { firstRowAsHeader: true, firstColumnAsCategory: true, useColumnAsSeries: false },
    )
    expect(built.series).toMatchObject([
      { name: '收入', categories: ['Jan', 'Feb'], values: [2, 3] },
      { name: '利润', categories: ['Jan', 'Feb'], values: [4, 5] },
    ])
    expect(built.series[0]?.valuesRef).toBe("'Q1 O''Brien'!$B$2:$C$2")
  })

  it('infers the three decisions once and returns them explicitly', () => {
    const built = buildCataChartSeries(
      sheet([
        ['Month', 'Sales'],
        ['Jan', 1],
        ['Feb', 2],
        ['Mar', 3],
      ]),
      { startRow: 0, startColumn: 0, endRow: 3, endColumn: 1 },
      parseCataChartType('line'),
    )
    expect(built).toMatchObject({
      firstRowAsHeader: true,
      firstColumnAsCategory: true,
      useColumnAsSeries: true,
    })
  })

  it('rejects hidden source axes and numeric-looking text in a value vector', () => {
    expect(() =>
      buildCataChartSeries(
        sheet(
          [
            ['Month', 'Sales'],
            ['Jan', 1],
          ],
          'Data',
          { hiddenRows: { '2': true } },
        ),
        { startRow: 0, startColumn: 0, endRow: 1, endColumn: 1 },
        parseCataChartType('line'),
        { firstRowAsHeader: true, firstColumnAsCategory: true, useColumnAsSeries: true },
      ),
    ).toThrow(/hidden row/i)
    expect(() =>
      buildCataChartSeries(
        sheet([
          ['Month', 'Sales'],
          ['Jan', '12'],
        ]),
        { startRow: 0, startColumn: 0, endRow: 1, endColumn: 1 },
        parseCataChartType('line'),
        { firstRowAsHeader: true, firstColumnAsCategory: true, useColumnAsSeries: true },
      ),
    ).toThrow(/text.*numeric|numeric.*text/i)
    expect(() =>
      buildCataChartSeries(
        sheet(
          [
            ['Month', 'Sales'],
            ['Jan', 1],
          ],
          'Data',
          { hiddenColumns: { B: true } },
        ),
        { startRow: 0, startColumn: 0, endRow: 1, endColumn: 1 },
        parseCataChartType('line'),
      ),
    ).toThrow(/hidden column/i)
  })

  it('turns sparse numeric points into zero but rejects booleans in value vectors', () => {
    const sparse = buildCataChartSeries(
      sheet([
        ['Month', 'Sales'],
        ['Jan', null],
        ['Feb', 2],
      ]),
      { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
      parseCataChartType('line'),
      { firstRowAsHeader: true, firstColumnAsCategory: true, useColumnAsSeries: true },
    )
    expect(sparse.series[0]?.values).toEqual([0, 2])
    expect(() =>
      buildCataChartSeries(
        sheet([
          ['Month', 'Sales'],
          ['Jan', true],
        ]),
        { startRow: 0, startColumn: 0, endRow: 1, endColumn: 1 },
        parseCataChartType('line'),
        { firstRowAsHeader: true, firstColumnAsCategory: true, useColumnAsSeries: true },
      ),
    ).toThrow(/non-numeric/i)
  })

  it('enforces the 2,000-cell safety boundary', () => {
    expect(() =>
      buildCataChartSeries(
        sheet([[1]]),
        { startRow: 0, startColumn: 0, endRow: 39, endColumn: 49 },
        parseCataChartType('line'),
      ),
    ).not.toThrow()
    expect(() =>
      buildCataChartSeries(
        sheet([[1]]),
        { startRow: 0, startColumn: 0, endRow: 39, endColumn: 50 },
        parseCataChartType('line'),
      ),
    ).toThrow(/2,000|2000/)
  })

  it('pairs scatter X/Y vectors and bubble X/Y/size vectors', () => {
    const data = sheet([
      ['X1', 'Y1', 'X2', 'Y2', 'Size2'],
      [1, 10, 2, 20, 5],
      [3, 30, 4, 40, 6],
    ])
    const scatter = buildCataChartSeries(
      data,
      { startRow: 0, startColumn: 0, endRow: 2, endColumn: 3 },
      parseCataChartType('scatter'),
      { firstRowAsHeader: true, firstColumnAsCategory: false, useColumnAsSeries: true },
    )
    expect(scatter.series).toMatchObject([
      { name: 'Y1', categories: ['1', '3'], values: [10, 30] },
      { name: 'Y2', categories: ['2', '4'], values: [20, 40] },
    ])
    const bubble = buildCataChartSeries(
      data,
      { startRow: 0, startColumn: 2, endRow: 2, endColumn: 4 },
      parseCataChartType('bubble'),
      { firstRowAsHeader: true, firstColumnAsCategory: false, useColumnAsSeries: true },
    )
    expect(bubble.series[0]).toMatchObject({
      name: 'Y2',
      categories: ['2', '4'],
      values: [20, 40],
      bubbleSizes: [5, 6],
    })
  })

  it('validates single-series and stock family cardinality', () => {
    const data = sheet([
      ['Day', 'Low', 'High', 'Close'],
      ['Mon', 1, 4, 3],
      ['Tue', 2, 5, 4],
    ])
    expect(() =>
      buildCataChartSeries(data, range, parseCataChartType('pie'), {
        firstRowAsHeader: true,
        firstColumnAsCategory: true,
        useColumnAsSeries: true,
      }),
    ).toThrow(/single series/i)
    expect(
      buildCataChartSeries(
        data,
        { startRow: 0, startColumn: 0, endRow: 2, endColumn: 3 },
        parseCataChartType('highLowCloseStock'),
        {
          firstRowAsHeader: true,
          firstColumnAsCategory: true,
          useColumnAsSeries: true,
        },
      ).series,
    ).toHaveLength(3)
    expect(() =>
      buildCataChartSeries(
        data,
        { startRow: 0, startColumn: 0, endRow: 2, endColumn: 3 },
        parseCataChartType('openHighLowCloseStock'),
        {
          firstRowAsHeader: true,
          firstColumnAsCategory: true,
          useColumnAsSeries: true,
        },
      ),
    ).toThrow(/requires 4 series/i)
  })

  it('accepts every supported stock layout and rejects a one-series combo', () => {
    const buildStock = (
      name: 'openHighLowCloseStock' | 'volumeHighLowCloseStock' | 'volumeOpenHighLowCloseStock',
      rows: readonly (readonly CellState['value'][])[],
    ) =>
      buildCataChartSeries(
        sheet(rows),
        { startRow: 0, startColumn: 0, endRow: 2, endColumn: rows[0]!.length - 1 },
        parseCataChartType(name),
        { firstRowAsHeader: true, firstColumnAsCategory: true, useColumnAsSeries: true },
      )
    expect(
      buildStock('openHighLowCloseStock', [
        ['Day', 'Open', 'High', 'Low', 'Close'],
        ['Mon', 2, 5, 1, 4],
        ['Tue', 3, 6, 2, 5],
      ]).series,
    ).toHaveLength(4)
    expect(
      buildStock('volumeHighLowCloseStock', [
        ['Day', 'Volume', 'High', 'Low', 'Close'],
        ['Mon', 100, 5, 1, 4],
        ['Tue', 120, 6, 2, 5],
      ]).series,
    ).toHaveLength(4)
    expect(
      buildStock('volumeOpenHighLowCloseStock', [
        ['Day', 'Volume', 'Open', 'High', 'Low', 'Close'],
        ['Mon', 100, 2, 5, 1, 4],
        ['Tue', 120, 3, 6, 2, 5],
      ]).series,
    ).toHaveLength(5)
    expect(() =>
      buildCataChartSeries(
        sheet([
          ['Month', 'Only'],
          ['Jan', 1],
        ]),
        { startRow: 0, startColumn: 0, endRow: 1, endColumn: 1 },
        parseCataChartType('customCombo'),
        { firstRowAsHeader: true, firstColumnAsCategory: true, useColumnAsSeries: true },
      ),
    ).toThrow(/at least 2 series/i)
  })
})
