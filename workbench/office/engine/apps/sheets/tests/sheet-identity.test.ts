import { describe, expect, it } from 'vitest'
import { nextNumericSheetId, sheetNameKey, sheetNamesEqual } from '../src/domain/sheet-identity'

describe('worksheet identity boundaries', () => {
  it('uses a deterministic invariant fold without Turkish dotless-I equivalence', () => {
    expect(sheetNamesEqual('Σ', 'ς')).toBe(true)
    expect(sheetNamesEqual('ß', 'SS')).toBe(true)
    expect(sheetNamesEqual('I', 'ı')).toBe(false)
    expect(sheetNamesEqual('İ', 'i')).toBe(false)
    expect(sheetNameKey('e\u0301')).toBe(sheetNameKey('É'))
  })

  it('allocates only inside the OOXML UInt32 sheetId domain', () => {
    expect(nextNumericSheetId([{ id: 'sheet-4294967294' }])).toBe('sheet-4294967295')
    expect(() => nextNumericSheetId([{ id: 'sheet-4294967295' }])).toThrow('UInt32')
    expect(() => nextNumericSheetId([{ id: 'sheet-4294967296' }])).toThrow('UInt32')
  })
})
