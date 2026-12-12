import { describe, expect, it } from 'vitest'

import { visitFormulaReferences } from '../src/domain/formula-sheet-reference'

function references(formula: string): readonly string[] {
  const tokens: string[] = []
  expect(
    visitFormulaReferences(formula, (reference) => {
      tokens.push(reference.token)
    }),
  ).toBe(true)
  return tokens
}

describe('formula reference lexical boundaries', () => {
  it.each(['XFD1.Name', 'XFD1\\Name', 'XFD1总计', 'XFD1.总计', 'XFD1Δ'])(
    'treats %s as one defined-name token rather than an A1 prefix',
    (name) => {
      expect(references(`=${name}`)).toEqual([])
    },
  )

  it('still recognizes spill, intersection, qualified, absolute, and range references', () => {
    expect(references("=A1#+@B2+Sheet1!C3+'O''Brien'!$D$4:$E$5")).toEqual([
      'A1',
      'B2',
      'C3',
      '$D$4:$E$5',
    ])
  })

  it('does not invent a reference from an existing #REF error', () => {
    expect(references('=#REF!+XFD1.Name')).toEqual([])
  })
})
