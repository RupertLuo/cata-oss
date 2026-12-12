import { describe, expect, it } from 'vitest'
import { ExternalOverwriteAuthorizations } from '../src/main/external-overwrite-authorization'

describe('ExternalOverwriteAuthorizations', () => {
  const pathA = 'C:\\docs\\a.docx'
  const pathB = 'C:\\docs\\b.docx'

  it('rejects overwrite without an exact prompt-backed grant', () => {
    const auth = new ExternalOverwriteAuthorizations<object>()
    const sender = {}

    expect(auth.consume(sender, pathA)).toBeUndefined()
    auth.beginConflict(sender, pathA)
    expect(auth.consume(sender, pathA)).toBeUndefined()
    auth.observePrompt(sender, pathA, 'observed-sha')
    expect(auth.consume(sender, pathA)).toBeUndefined()
  })

  it('binds a one-shot grant to sender, path, and prompt-observed SHA', () => {
    const auth = new ExternalOverwriteAuthorizations<object>()
    const sender = {}
    const wrongSender = {}

    auth.beginConflict(sender, pathA)
    const prompt = auth.observePrompt(sender, pathA, 'observed-sha')
    expect(prompt).toEqual({ sender, path: pathA, observedSha256: 'observed-sha' })
    expect(auth.grant(prompt!)).toBe(true)

    expect(auth.consume(wrongSender, pathA)).toBeUndefined()
    expect(auth.consume(sender, pathB)).toBeUndefined()
    expect(auth.consume(sender, pathA)).toBe('observed-sha')
    expect(auth.consume(sender, pathA)).toBeUndefined()
  })

  it('does not grant when a newer conflict replaced the prompt', () => {
    const auth = new ExternalOverwriteAuthorizations<object>()
    const sender = {}

    auth.beginConflict(sender, pathA)
    const stalePrompt = auth.observePrompt(sender, pathA, 'old-sha')!
    auth.beginConflict(sender, pathA)

    expect(auth.grant(stalePrompt)).toBe(false)
    expect(auth.consume(sender, pathA)).toBeUndefined()
  })

  it('clears pending conflicts and grants on cancel, reload, save-as, or teardown', () => {
    const auth = new ExternalOverwriteAuthorizations<object>()
    const sender = {}

    for (const clear of [
      () => auth.clearPath(sender, pathA),
      () => auth.clearSender(sender),
    ]) {
      auth.beginConflict(sender, pathA)
      const prompt = auth.observePrompt(sender, pathA, 'observed-sha')!
      expect(auth.grant(prompt)).toBe(true)
      clear()
      expect(auth.consume(sender, pathA)).toBeUndefined()
      expect(auth.pending(sender)).toBeUndefined()
    }
  })
})
