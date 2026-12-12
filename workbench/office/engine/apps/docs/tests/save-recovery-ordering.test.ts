import { canceled, success } from '@genoffice/office-runtime'
import { describe, expect, it, vi } from 'vitest'
import { bookkeepValidatedSaveResult } from '../src/main/save-bookkeeping'
import { createProductionSaveRecoveryOrchestrator } from '../src/main/save-recovery-ordering'

describe('production save recovery ordering', () => {
  it.each([
    ['save' as const, 'current.docx'],
    ['saveAs' as const, 'previous.docx'],
    ['saveNew' as const, 'previous.docx'],
  ])('revokes the applicable recovery path synchronously before %s awaits', (method, path) => {
    const order: string[] = []
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })

    const orchestrator = createProductionSaveRecoveryOrchestrator((value) =>
      order.push(`revoke:${value}`),
    )
    const pending = orchestrator[method](path, async () => {
      order.push('operation')
      await blocked
      return 'done'
    })

    expect(order).toEqual([`revoke:${path}`, 'operation'])
    release()
    return expect(pending).resolves.toBe('done')
  })

  it('does not delete recovery on save-as cancellation or failure', async () => {
    const revoke = vi.fn()
    const clear = vi.fn()
    const deps = {
      installBaseline: vi.fn(),
      allowPath: vi.fn(),
      clearRecovery: clear,
      pushRecent: vi.fn(),
      notifySaved: vi.fn(),
    }
    const orchestrator = createProductionSaveRecoveryOrchestrator(revoke)

    await expect(
      orchestrator.saveAs('previous.docx', async () =>
        bookkeepValidatedSaveResult(canceled(), { previousPath: 'previous.docx' }, deps),
      ),
    ).resolves.toBe(false)

    expect(revoke).toHaveBeenCalledWith('previous.docx')
    expect(clear).not.toHaveBeenCalled()
  })

  it('clears the committed and previous recovery paths only after save-as succeeds', async () => {
    const order: string[] = []
    const bytes = Buffer.from('saved')
    const orchestrator = createProductionSaveRecoveryOrchestrator((path) =>
      order.push(`revoke:${path}`),
    )

    await orchestrator.saveAs('previous.docx', async () => {
      order.push('operation')
      bookkeepValidatedSaveResult(
        success({ filePath: 'new.docx', bytes, targetChanged: true }),
        { previousPath: 'previous.docx' },
        {
          installBaseline: vi.fn(),
          allowPath: vi.fn(),
          clearRecovery: (path) => order.push(`clear:${path}`),
          pushRecent: vi.fn(),
          notifySaved: vi.fn(),
        },
      )
    })

    expect(order).toEqual([
      'revoke:previous.docx',
      'operation',
      'clear:new.docx',
      'clear:previous.docx',
    ])
  })

  it('has no recovery path to revoke for a pathless first save-new', async () => {
    const revoke = vi.fn()
    const orchestrator = createProductionSaveRecoveryOrchestrator(revoke)
    await orchestrator.saveNew(undefined, async () => undefined)
    expect(revoke).not.toHaveBeenCalled()
  })
})
