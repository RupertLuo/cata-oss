import { describe, expect, it } from 'vitest'
import { buildRendererSessionState } from '../src/renderer/session-state'

describe('buildRendererSessionState', () => {
  it('does not report an initial clean state before boot hydration completes', () => {
    expect(buildRendererSessionState(false, false, false, false, undefined)).toBeUndefined()
  })

  it('reports only primitive session state after hydration', () => {
    expect(buildRendererSessionState(true, true, true, false, 'report.docx')).toEqual({
      dirty: true,
      readOnly: false,
      filePath: 'report.docx',
    })
  })

  it('omits a file path for a hydrated unsaved document', () => {
    expect(buildRendererSessionState(true, true, false, true, undefined)).toEqual({
      dirty: false,
      readOnly: true,
    })
  })
})
