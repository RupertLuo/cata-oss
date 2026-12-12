import { describe, expect, it } from 'vitest'
import { canceled, failed, success, type OfficeDiagnostic } from '../src/index'

const diagnostic: OfficeDiagnostic = {
  id: 'save-failed',
  code: 'SAVE_SERIALIZE_FAILED',
  severity: 'error',
  module: 'docs',
  operation: 'save',
  stage: 'serialize',
  message: 'The document could not be saved.',
  recoverable: true,
  actions: ['save-as'],
  context: {},
}

describe('Office results', () => {
  it('creates successful results with an empty warnings collection by default', () => {
    expect(success(3)).toEqual({ status: 'success', value: 3, warnings: [] })
  })

  it('creates canceled results without a value', () => {
    expect(canceled()).toEqual({ status: 'canceled' })
  })

  it('creates failed results with the supplied diagnostic', () => {
    expect(failed(diagnostic)).toEqual({ status: 'failed', error: diagnostic })
  })
})
