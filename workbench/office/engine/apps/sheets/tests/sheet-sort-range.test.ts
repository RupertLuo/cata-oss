import { describe, expect, it } from 'vitest'
import { sortWorksheetRange } from '../src/domain/sheet-sort-range'
import type { WorksheetState } from '../src/domain/workbook.types'

const RANGE = { startRow: 0, startColumn: 0, endRow: 4, endColumn: 2 } as const

function sheet(overrides: Partial<WorksheetState> = {}): WorksheetState {
  return {
    id: 'data',
    name: 'Data',
    cells: {
      A1: { value: 2 },
      B1: { value: 'b' },
      C1: { value: 'first' },
      A2: { value: 1 },
      B2: { value: 'z' },
      C2: { value: 'second' },
      A3: { value: 2 },
      B3: { value: 'a' },
      C3: { value: 'third' },
      A4: { value: 2 },
      B4: { value: 'a' },
      C4: { value: 'fourth' },
    },
    ...overrides,
  }
}

describe('sheet_sort_range pure row permutation', () => {
  it('sorts every key lexicographically and preserves stable ties and sparse rows', () => {
    const original = sheet()
    const result = sortWorksheetRange(original, RANGE, [
      { column: 0, order: 'ascending' },
      { column: 1, order: 'ascending' },
    ])

    expect(result.changed).toBe(true)
    expect([
      result.sheet.cells.C1?.value,
      result.sheet.cells.C2?.value,
      result.sheet.cells.C3?.value,
      result.sheet.cells.C4?.value,
      result.sheet.cells.C5?.value,
    ]).toEqual(['second', 'third', 'fourth', 'first', undefined])
    expect(original).toEqual(sheet())
  })

  it('orders number, string, boolean, and blank deterministically in both directions', () => {
    const mixed = sheet({
      cells: {
        A1: { value: null },
        C1: { value: 'blank' },
        A2: { value: true },
        C2: { value: 'true' },
        A3: { value: '2' },
        C3: { value: 'string' },
        A4: { value: 2 },
        C4: { value: 'number' },
        A5: { value: false },
        C5: { value: 'false' },
      },
    })

    const ascending = sortWorksheetRange(mixed, RANGE, [{ column: 0, order: 'ascending' }])
    expect([1, 2, 3, 4, 5].map((row) => ascending.sheet.cells[`C${row}`]?.value)).toEqual([
      'number',
      'string',
      'false',
      'true',
      'blank',
    ])

    const descending = sortWorksheetRange(mixed, RANGE, [{ column: 0, order: 'descending' }])
    expect([1, 2, 3, 4, 5].map((row) => descending.sheet.cells[`C${row}`]?.value)).toEqual([
      'true',
      'false',
      'string',
      'number',
      'blank',
    ])
  })

  it('uses case-insensitive locale/numeric text ordering', () => {
    const source = sheet({
      cells: {
        A1: { value: 'item10' },
        B1: { value: 'ten' },
        A2: { value: 'Item2' },
        B2: { value: 'two-upper' },
        A3: { value: 'item2' },
        B3: { value: 'two-lower' },
      },
    })
    const result = sortWorksheetRange(
      source,
      { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
      [{ column: 0, order: 'ascending' }],
    )
    expect([1, 2, 3].map((row) => result.sheet.cells[`B${row}`]?.value)).toEqual([
      'two-upper',
      'two-lower',
      'ten',
    ])
  })

  it('pins the header and moves full supported row state at exact range bounds', () => {
    const source = sheet({
      cells: {
        A1: { value: 'key' },
        B1: { value: 'value' },
        A2: { value: 2 },
        B2: { value: 'two' },
        A3: { value: 1 },
        B3: { value: 'one' },
      },
      styles: { B2: { bold: true }, B3: { italic: true } },
      cellBorders: {
        B2: { bottom: { style: 'thin', color: 'FF112233' } },
        B3: { top: { style: 'double', color: 'FF445566' } },
      },
      hyperlinks: {
        B2: { id: 'link-two', target: 'https://two.test/' },
        B3: { id: 'link-one', target: 'https://one.test/' },
      },
      dataValidations: [
        {
          id: 'dv-one',
          type: 'LIST',
          target: {
            mode: 'range',
            ranges: [
              { sheetId: 'data', bounds: { startRow: 2, startColumn: 1, endRow: 2, endColumn: 1 } },
            ],
          },
          selectOptions: [{ id: 'ok', text: 'OK' }],
        },
      ],
    })

    const result = sortWorksheetRange(
      source,
      { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
      [{ column: 0, order: 'ascending' }],
      true,
    )

    expect(result.sheet.cells.A1?.value).toBe('key')
    expect(result.sheet.cells.B2?.value).toBe('one')
    expect(result.sheet.styles?.B2).toEqual({ italic: true })
    expect(result.sheet.cellBorders?.B2?.top?.style).toBe('double')
    expect(result.sheet.hyperlinks?.B2?.id).toBe('link-one')
    expect(result.sheet.dataValidations?.[0]?.target).toEqual({
      mode: 'range',
      ranges: [
        { sheetId: 'data', bounds: { startRow: 1, startColumn: 1, endRow: 1, endColumn: 1 } },
      ],
    })
  })

  it.each([
    ['formula', sheet({ cells: { A1: { value: null, formula: '=B1' } } })],
    ['merge', sheet({ merges: ['A1:B1'] })],
    [
      'filter',
      sheet({
        autoFilter: {
          id: 'filter:data',
          range: { startRow: 0, startColumn: 0, endRow: 4, endColumn: 2 },
          headerRange: { startRow: 0, startColumn: 0, endRow: 0, endColumn: 2 },
          columns: [],
          manualHiddenRows: [],
          filterHiddenRows: [],
        },
      }),
    ],
    ['row metadata', sheet({ rowHeights: { '1': 20 } })],
    [
      'drawing',
      sheet({
        visuals: [
          {
            id: 'chart-1',
            sheetId: 'data',
            kind: 'chart',
            anchor: {
              fromRow: 0,
              fromColumn: 0,
              fromRowOffset: 0,
              fromColumnOffset: 0,
              toRow: 3,
              toColumn: 2,
              toRowOffset: 0,
              toColumnOffset: 0,
            },
            chart: { chartTypes: ['barChart'], title: 'Chart', series: [] },
          },
        ],
      }),
    ],
    [
      'column validation',
      sheet({
        dataValidations: [
          {
            id: 'dv-column',
            type: 'WHOLE',
            target: {
              mode: 'column',
              sheetId: 'data',
              columns: [{ startColumn: 0, endColumn: 0 }],
              ignoreRows: 0,
              inheritNewRows: true,
            },
            operator: 'greater_than',
            formula1: '0',
          },
        ],
      }),
    ],
  ] as const)(
    'rejects an intersecting unsupported %s without mutating the worksheet',
    (_label, source) => {
      const before = structuredClone(source)
      expect(() => sortWorksheetRange(source, RANGE, [{ column: 0, order: 'ascending' }])).toThrow(
        /cannot be sorted safely/,
      )
      expect(source).toEqual(before)
    },
  )

  it('returns a no-op for an already ordered range', () => {
    const ordered = sheet({
      cells: { A1: { value: 1 }, A2: { value: 2 }, A3: { value: 3 } },
    })
    const result = sortWorksheetRange(
      ordered,
      { startRow: 0, startColumn: 0, endRow: 2, endColumn: 0 },
      [{ column: 0, order: 'ascending' }],
    )
    expect(result).toEqual({ changed: false, sheet: ordered })
  })

  it('refreshes a Cata chart whose source rows are sorted away from its anchor', () => {
    const source = sheet({
      cells: {
        A1: { value: 'Name' },
        B1: { value: 'Amount' },
        A2: { value: 'Beta' },
        B2: { value: 2 },
        A3: { value: 'Alpha' },
        B3: { value: 1 },
      },
      visuals: [
        {
          id: 'chart-sort',
          drawingId: 'chart-sort',
          sheetId: 'data',
          kind: 'chart',
          anchor: {
            kind: 'oneCell',
            fromRow: 5,
            fromColumn: 4,
            fromRowOffset: 0,
            fromColumnOffset: 0,
            toRow: 5,
            toColumn: 4,
            toRowOffset: 0,
            toColumnOffset: 0,
            widthEmu: 4_572_000,
            heightEmu: 2_743_200,
          },
          chart: {
            chartTypes: ['lineChart'],
            title: 'Sorted',
            series: [
              {
                name: 'Amount',
                categories: ['Beta', 'Alpha'],
                values: [2, 1],
                categoriesRef: "'Data'!$A$2:$A$3",
                valuesRef: "'Data'!$B$2:$B$3",
              },
            ],
            cata: {
              type: 'line',
              source: {
                sheetId: 'data',
                dataRange: { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
                firstRowAsHeader: true,
                firstColumnAsCategory: true,
                useColumnAsSeries: true,
              },
            },
          },
        },
      ],
    })
    const result = sortWorksheetRange(
      source,
      { startRow: 1, startColumn: 0, endRow: 2, endColumn: 1 },
      [{ column: 1, order: 'ascending' }],
    )
    expect([result.sheet.cells.A2?.value, result.sheet.cells.A3?.value]).toEqual(['Alpha', 'Beta'])
    expect(result.sheet.visuals?.[0]?.chart.series[0]).toMatchObject({
      categories: ['Alpha', 'Beta'],
      values: [1, 2],
      categoriesRef: "'Data'!$A$2:$A$3",
      valuesRef: "'Data'!$B$2:$B$3",
    })
  })

  it('rejects a sorted source used by an external chart without rebuild metadata', () => {
    const source = sheet({
      visuals: [
        {
          id: 'chart-opaque-sort',
          sheetId: 'data',
          kind: 'chart',
          anchor: {
            kind: 'oneCell',
            fromRow: 8,
            fromColumn: 8,
            fromRowOffset: 0,
            fromColumnOffset: 0,
            toRow: 8,
            toColumn: 8,
            toRowOffset: 0,
            toColumnOffset: 0,
          },
          chart: {
            chartTypes: ['lineChart'],
            title: 'Opaque',
            series: [
              {
                name: 'Series',
                categories: ['2', '1'],
                values: [2, 1],
                categoriesRef: "'data'!$A$1:$A$4",
                valuesRef: "'DATA'!$B$1:$B$4",
              },
            ],
          },
        },
      ],
    })
    expect(() => sortWorksheetRange(source, RANGE, [{ column: 0, order: 'ascending' }])).toThrow(
      /chart source.*cannot be sorted safely/,
    )
  })

  it.each([
    ['empty keys', []],
    [
      'duplicate keys',
      [
        { column: 0, order: 'ascending' },
        { column: 0, order: 'descending' },
      ],
    ],
    ['key before range', [{ column: 0, order: 'ascending' }]],
    ['key after range', [{ column: 3, order: 'ascending' }]],
  ] as const)('rejects %s without mutating the worksheet', (_label, keys) => {
    const source = sheet()
    const before = structuredClone(source)
    expect(() =>
      sortWorksheetRange(source, { startRow: 0, startColumn: 1, endRow: 4, endColumn: 2 }, keys),
    ).toThrow(/cannot be sorted safely/)
    expect(source).toEqual(before)
  })
})
