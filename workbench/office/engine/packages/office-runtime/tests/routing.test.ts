import { describe, expect, it } from 'vitest'
import { extensionKind, redactUserHome } from '../src/index'

describe('extensionKind', () => {
  it.each([
    ['report.DOCX', 'document'],
    ['book.xlsx', 'spreadsheet'],
    ['deck.pptx', 'presentation'],
  ] as const)('routes %s to %s', (filePath, kind) => {
    expect(extensionKind(filePath)).toBe(kind)
  })

  it('does not route legacy Office extensions', () => {
    expect(extensionKind('old.doc')).toBeUndefined()
  })
})

describe('redactUserHome', () => {
  it.each([
    ['C:\\Users\\kailu\\file.docx', 'C:\\Users\\kailu', '%USER_HOME%\\file.docx'],
    ['c:/users/KAILU/file.docx', 'C:\\Users\\kailu', '%USER_HOME%/file.docx'],
    ['C:\\Users\\kailu2\\file.docx', 'C:\\Users\\kailu', 'C:\\Users\\kailu2\\file.docx'],
  ])('redacts %s only when it is the configured home directory', (value, userHome, expected) => {
    expect(redactUserHome(value, userHome)).toBe(expected)
  })
})
