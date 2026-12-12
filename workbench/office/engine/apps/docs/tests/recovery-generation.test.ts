import { describe, expect, it } from 'vitest'
import { RecoveryGenerationManager } from '../src/main/recovery-generation'

describe('RecoveryGenerationManager', () => {
  const path = 'C:\\docs\\report.docx'

  it('rejects an old build token whose late write arrives after save/discard clear', () => {
    const manager = new RecoveryGenerationManager<object>()
    const sender = {}
    const oldBuild = manager.begin(sender, path)

    manager.invalidatePath(path)

    expect(manager.consume(sender, path, oldBuild)).toBe(false)
  })

  it('accepts exactly once a new build begun after clear', () => {
    const manager = new RecoveryGenerationManager<object>()
    const sender = {}
    const oldBuild = manager.begin(sender, path)
    manager.invalidatePath(path)
    const newBuild = manager.begin(sender, path)

    expect(manager.consume(sender, path, oldBuild)).toBe(false)
    expect(manager.consume(sender, path, newBuild)).toBe(true)
    expect(manager.consume(sender, path, newBuild)).toBe(false)
  })

  it('rejects a late old build after the exact renderer session is torn down', () => {
    const manager = new RecoveryGenerationManager<object>()
    const sender = {}
    const otherSender = {}
    const oldBuild = manager.begin(sender, path)
    const otherBuild = manager.begin(otherSender, path)

    manager.invalidateSender(sender)

    expect(manager.consume(sender, path, oldBuild)).toBe(false)
    expect(manager.consume(otherSender, path, otherBuild)).toBe(true)
  })

  it('versions overlapping builds so the older completion cannot land last', () => {
    const manager = new RecoveryGenerationManager<object>()
    const sender = {}
    const older = manager.begin(sender, path)
    const newer = manager.begin(sender, path)

    expect(manager.consume(sender, path, older)).toBe(false)
    expect(manager.consume(sender, path, newer)).toBe(true)
  })
})
