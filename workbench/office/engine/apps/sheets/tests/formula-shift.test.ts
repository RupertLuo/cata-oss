import { describe, expect, it } from 'vitest'

import { shiftFormulaRefs } from '../src/domain/formula-shift'
import type { StructuralOperation } from '../src/domain/workbook-dsl'

const insertRows = (row: number, count = 1): StructuralOperation => ({
  op: 'insert_rows',
  sheetId: 's1',
  row,
  count,
})
const deleteRows = (row: number, count = 1): StructuralOperation => ({
  op: 'delete_rows',
  sheetId: 's1',
  row,
  count,
})
const insertCols = (column: string, count = 1): StructuralOperation => ({
  op: 'insert_cols',
  sheetId: 's1',
  column,
  count,
})
const deleteCols = (column: string, count = 1): StructuralOperation => ({
  op: 'delete_cols',
  sheetId: 's1',
  column,
  count,
})

function shift(formula: string, op: StructuralOperation, sameSheet = true, opSheetName = 'Sheet1') {
  return shiftFormulaRefs(formula, op, sameSheet, opSheetName)
}

describe('shiftFormulaRefs: row inserts', () => {
  it('shifts refs at or below the insertion point', () => {
    expect(shift('=SUM(B2:B10)+A1', insertRows(5, 2)).formula).toBe('=SUM(B2:B12)+A1')
  })

  it('shifts absolute refs too (structural edits ignore $)', () => {
    expect(shift('=$B$5+B$5+$B5', insertRows(3)).formula).toBe('=$B$6+B$6+$B6')
  })

  it('leaves refs above the insertion point alone', () => {
    const result = shift('=A1+A2', insertRows(5))
    expect(result.formula).toBe('=A1+A2')
    expect(result.changed).toBe(false)
  })
})

describe('shiftFormulaRefs: row deletes', () => {
  it('shifts refs below the deleted rows up', () => {
    expect(shift('=A10', deleteRows(2, 3)).formula).toBe('=A7')
  })

  it('turns a ref into #REF! when its row is deleted', () => {
    const result = shift('=A3*2', deleteRows(3))
    expect(result.formula).toBe('=#REF!*2')
    expect(result.hasRefError).toBe(true)
  })

  it('shrinks a range whose end is deleted', () => {
    expect(shift('=SUM(B2:B4)', deleteRows(3, 3)).formula).toBe('=SUM(B2:B2)')
  })

  it('shrinks a range whose start is deleted', () => {
    expect(shift('=SUM(B3:B10)', deleteRows(3, 2)).formula).toBe('=SUM(B3:B8)')
  })

  it('turns a fully deleted range into #REF!', () => {
    const result = shift('=SUM(B3:B4)', deleteRows(3, 2))
    expect(result.formula).toBe('=SUM(#REF!)')
    expect(result.hasRefError).toBe(true)
  })
})

describe('shiftFormulaRefs: column shifts', () => {
  it('shifts columns on insert and delete', () => {
    expect(shift('=SUM(C1:E1)', insertCols('B', 2)).formula).toBe('=SUM(E1:G1)')
    expect(shift('=D1', deleteCols('B')).formula).toBe('=C1')
    expect(shift('=B1', deleteCols('B')).hasRefError).toBe(true)
  })
})

describe('shiftFormulaRefs: what must NOT be rewritten', () => {
  it('does not mangle function names containing digits', () => {
    const result = shift('=LOG10(A1)', insertRows(5))
    expect(result.formula).toBe('=LOG10(A1)')
  })

  it('skips refs inside string literals', () => {
    expect(shift('="see B5"&B5', insertRows(3)).formula).toBe('="see B5"&B6')
  })

  it('ignores bare refs when the formula lives on a different sheet', () => {
    expect(shift('=B5', insertRows(3), false).changed).toBe(false)
  })

  it('preserves complete nested table structured references byte-for-byte', () => {
    const structured = [
      'Table1[A1]',
      'Table1[Column A1]',
      'Table1[[#Headers],[A1]]',
      'Table1[@[A1]]',
      'Table1[[A1]:[B2]]',
      'Table1[[#Headers],[Data!B2]]',
      'Table1[Column Data!B2]',
    ].join('+')
    expect(shift(`=${structured}+Sheet1!B5`, insertRows(3), false).formula).toBe(
      `=${structured}+Sheet1!B6`,
    )
  })

  it('preserves external qualifiers and unbalanced bracket tails', () => {
    const formula =
      "=[1]Sheet1!B5+[Other.xlsx]Sheet1!B5+'C:\\Folder\\[Book.xlsx]Sheet1'!B5+" +
      'Table1[[B5]+Sheet1!B5'
    expect(shift(formula, insertRows(3), false).formula).toBe(formula)
  })
})

describe('shiftFormulaRefs: sheet prefixes', () => {
  it('rewrites prefixed refs that target the op sheet', () => {
    expect(shift("=Sheet1!B5+'Sheet1'!C5", insertRows(3), false).formula).toBe(
      "=Sheet1!B6+'Sheet1'!C6",
    )
  })

  it('leaves prefixed refs to other sheets alone', () => {
    expect(shift('=Other!B5', insertRows(3), true).formula).toBe('=Other!B5')
  })

  it('handles quoted sheet names with spaces', () => {
    expect(shift("='My Data'!B5", insertRows(3), false, 'My Data').formula).toBe("='My Data'!B6")
  })
})

describe('shiftFormulaRefs: OOXML grid boundaries', () => {
  it.each([
    ['bare last column', '=XFD1', insertCols('A')],
    ['absolute last column', '=$XFD$1', insertCols('A')],
    ['last column range endpoint', '=SUM(XFC1:XFD1)', insertCols('A')],
    ['multiple references', '=SUM(A1,$XFD$1)+XFD2', insertCols('A')],
    ['whole last column', '=SUM($XFD:$XFD)', insertCols('A')],
    ['bare last row', '=A1048576', insertRows(1)],
    ['absolute last row', '=$A$1048576', insertRows(1)],
    ['last row range endpoint', '=SUM(A1048575:A1048576)', insertRows(1)],
    ['whole last row', '=SUM($1048576:$1048576)', insertRows(1)],
    ['non-positive input row', '=A0', insertRows(1)],
    ['negative clamped range endpoint', '=SUM(A2:A1)', deleteRows(1)],
  ] as const)('rejects %s overflow deterministically', (_label, formula, operation) => {
    expect(() => shift(formula, operation)).toThrowError(
      'formula reference shift exceeds the OOXML grid',
    )
  })

  it.each([
    ['unquoted qualifier', '=Sheet1!XFD1', 'Sheet1'],
    ['quoted qualifier', "='My Data'!XFD1", 'My Data'],
    ['escaped quote qualifier', "='O''Brien'!XFD1", "O'Brien"],
  ] as const)('rejects %s overflow for the target sheet', (_label, formula, sheetName) => {
    expect(() => shift(formula, insertCols('A'), false, sheetName)).toThrowError(
      'formula reference shift exceeds the OOXML grid',
    )
  })

  it('keeps legal edge references that the operation does not affect', () => {
    expect(shift('=$XFD$1', insertRows(2))).toEqual({
      formula: '=$XFD$1',
      changed: false,
      hasRefError: false,
    })
    expect(shift('=$A$1048576', insertCols('B'))).toEqual({
      formula: '=$A$1048576',
      changed: false,
      hasRefError: false,
    })
  })

  it('does not misclassify literals, names, structured refs, external books, or 3D refs', () => {
    const formula = '="XFD1"+XFD1Name+Table1[XFD1]+[Book.xlsx]Sheet1!XFD1+\'First:Last\'!XFD1'
    expect(shift(formula, insertCols('A'))).toEqual({
      formula,
      changed: false,
      hasRefError: false,
    })
  })

  it.each(['XFD1.Name', 'XFD1\\Name', 'XFD1总计', 'XFD1.总计', 'XFD1Δ'])(
    'keeps the defined name %s byte-identical',
    (name) => {
      const formula = `=${name}`
      expect(shift(formula, insertCols('B'))).toEqual({
        formula,
        changed: false,
        hasRefError: false,
      })
    },
  )

  it('shifts real spill, intersection, and legal qualified range references', () => {
    expect(shift('=A1#+@B1', insertCols('A')).formula).toBe('=B1#+@C1')
    expect(shift('=Sheet1!B2:C3', insertCols('B'), false).formula).toBe('=Sheet1!C2:D3')
  })
})

describe('shiftFormulaRefs: add_sheet is a no-op', () => {
  it('never changes formulas', () => {
    const result = shift('=A1', { op: 'add_sheet', name: 'New' })
    expect(result.changed).toBe(false)
  })
})
