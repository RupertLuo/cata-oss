import { describe, expect, it, vi } from 'vitest'
import {
  beginSaveRevision,
  hasSaveRevisionAdvanced,
  revisionedMutation,
  type SaveMutationChannel,
} from '../src/renderer/save-revision'

describe('save content revision', () => {
  it.each([
    'body',
    'comments',
    'header-footer',
    'theme',
    'ink',
    'section',
  ] satisfies SaveMutationChannel[])(
    'marks a mid-flight %s mutation as an incomplete saved snapshot',
    (channel) => {
      const revision = { current: 10 }
      const startedAt = beginSaveRevision(revision)
      const mutate = vi.fn()

      revisionedMutation(revision, channel, mutate)('changed')

      expect(mutate).toHaveBeenCalledWith('changed')
      expect(hasSaveRevisionAdvanced(revision, startedAt)).toBe(true)
    },
  )

  it('does not report a race when no DOCX-producing input changed', () => {
    const revision = { current: 4 }
    expect(hasSaveRevisionAdvanced(revision, beginSaveRevision(revision))).toBe(false)
  })
})
