import { describe, expect, it } from 'vitest'

import {
  canceledSlidesSave,
  failedSlidesOpen,
  failedSlidesSave,
  missingSlidesSession,
} from '../src/main/slides-diagnostics'

describe('Slides structured diagnostics', () => {
  it('represents Save As cancellation without an error-shaped legacy result', () => {
    const result = canceledSlidesSave()

    expect(result).toEqual({ status: 'canceled' })
    expect(result).not.toHaveProperty('ok')
    expect(result).not.toHaveProperty('error')
  })

  it.each(['save', 'save-as'] as const)(
    'maps a missing %s session to SESSION_STALE',
    (operation) => {
      const result = missingSlidesSession(operation)

      expect(result.status).toBe('failed')
      if (result.status !== 'failed') return
      expect(result.error).toMatchObject({
        code: 'SESSION_STALE',
        module: 'slides',
        operation,
        stage: 'serialize',
        recoverable: true,
        targetChanged: false,
      })
      expect(result).not.toHaveProperty('ok')
    },
  )

  it.each(['save', 'save-as'] as const)(
    'maps a %s parser or generator exception to SAVE_SERIALIZE_FAILED',
    (operation) => {
      const result = failedSlidesSave(new Error('generator exploded'), {
        operation,
        stage: 'serialize',
        filePath: 'C:\\decks\\quarterly.pptx',
      })

      expect(result.status).toBe('failed')
      if (result.status !== 'failed') return
      expect(result.error).toMatchObject({
        code: 'SAVE_SERIALIZE_FAILED',
        module: 'slides',
        operation,
        stage: 'serialize',
        targetChanged: false,
        context: { fileName: 'quarterly.pptx' },
      })
      expect(result.error.technicalDetail).toContain('generator exploded')
    },
  )

  it.each([
    ['verify', 'SAVE_VERIFY_FAILED', false],
    ['replace-target', 'SAVE_REPLACE_FAILED', false],
    ['reload', 'SAVE_RELOAD_FAILED', true],
  ] as const)('maps %s save failures to %s', (stage, code, targetChanged) => {
    const result = failedSlidesSave(new Error(stage), {
      operation: 'save',
      stage,
      filePath: '/tmp/deck.pptx',
    })

    expect(result.status).toBe('failed')
    if (result.status !== 'failed') return
    expect(result.error).toMatchObject({ code, stage, targetChanged })
  })

  it('maps a post-package engine parse failure to OOXML_PARSE_FAILED', () => {
    const result = failedSlidesOpen(new Error('relationship target missing'), '/tmp/deck.pptx')

    expect(result.status).toBe('failed')
    if (result.status !== 'failed') return
    expect(result.error).toMatchObject({
      code: 'OOXML_PARSE_FAILED',
      module: 'slides',
      operation: 'open',
      stage: 'parse',
      targetChanged: false,
      context: { fileName: 'deck.pptx' },
    })
  })
})
