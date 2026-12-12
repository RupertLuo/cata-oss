import { describe, expect, it, vi } from 'vitest'
import { runRecoveryBuildOnce } from '../src/renderer/recovery-build-guard'

describe('runRecoveryBuildOnce', () => {
  it('prevents overlapping 30-second recovery builds and releases after completion', async () => {
    const inFlight = { current: false }
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const work = vi.fn(async () => blocked)

    const first = runRecoveryBuildOnce(inFlight, work)
    await Promise.resolve()
    await expect(runRecoveryBuildOnce(inFlight, work)).resolves.toBe(false)
    expect(work).toHaveBeenCalledOnce()

    release()
    await expect(first).resolves.toBe(true)
    await expect(runRecoveryBuildOnce(inFlight, async () => undefined)).resolves.toBe(true)
  })
})
