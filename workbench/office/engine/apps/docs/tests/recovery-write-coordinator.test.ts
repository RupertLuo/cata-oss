import { describe, expect, it, vi } from 'vitest'
import { RecoveryWriteCoordinator } from '../src/main/recovery-write-coordinator'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('RecoveryWriteCoordinator', () => {
  it('serializes writes per path so an older slow write cannot land after a newer write', async () => {
    const coordinator = new RecoveryWriteCoordinator()
    const firstStarted = deferred()
    const releaseFirst = deferred()
    let stored = ''

    const first = coordinator.write('report.docx', async () => {
      firstStarted.resolve()
      await releaseFirst.promise
      stored = 'old'
    })
    await firstStarted.promise
    const secondWork = vi.fn(async () => {
      stored = 'new'
    })
    const second = coordinator.write('report.docx', secondWork)

    await Promise.resolve()
    expect(secondWork).not.toHaveBeenCalled()
    releaseFirst.resolve()
    await Promise.all([first, second])

    expect(stored).toBe('new')
  })

  it('orders a save/discard clear after an in-flight old write', async () => {
    const coordinator = new RecoveryWriteCoordinator()
    const started = deferred()
    const release = deferred()
    let stored: string | undefined

    const write = coordinator.write('report.docx', async () => {
      started.resolve()
      await release.promise
      stored = 'stale'
    })
    await started.promise
    const clear = coordinator.clear('report.docx', async () => {
      stored = undefined
    })
    release.resolve()

    await expect(write).resolves.toEqual({ superseded: true })
    await clear
    expect(stored).toBeUndefined()
  })

  it('keeps a recovery write that starts after the latest save/discard epoch', async () => {
    const coordinator = new RecoveryWriteCoordinator()
    let stored: string | undefined = 'old'

    const clear = coordinator.clear('report.docx', async () => {
      stored = undefined
    })
    const write = coordinator.write('report.docx', async () => {
      stored = 'new'
    })

    await Promise.all([clear, write])
    expect(await write).toEqual({ superseded: false })
    expect(stored).toBe('new')
  })
})
