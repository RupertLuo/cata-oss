/**
 * A dirty workbook gets a crash-recovery copy through the
 * same save pipeline, but recovery mode must never touch the opened file, prompt,
 * or clear the journal — the whole point is that unsaved work survives a crash.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { OfficeDiagnosticCode } from '@genoffice/office-runtime'
import { handleSave, type SaveContext } from '../src/renderer/save-actions'
import { createEditJournal, journalSize, recordSetRangeValues } from '../src/renderer/edit-journal'
import type { WorkbookSaveResult } from '../src/shared/desktop-api'

const saveWorkbookEdits = vi.fn()
const writeWorkbookRecovery = vi.fn()

const dirtySaveOutcomes: Array<readonly [string, WorkbookSaveResult]> = [
  ['canceled', { status: 'canceled' }],
  ...(
    [
      'SAVE_TEMP_WRITE_FAILED',
      'SAVE_VERIFY_FAILED',
      'SAVE_EXTERNAL_MODIFIED',
      'SAVE_REPLACE_FAILED',
    ] as const satisfies readonly OfficeDiagnosticCode[]
  ).map((code): readonly [string, WorkbookSaveResult] => [
    code,
    {
      status: 'failed',
      error: {
        id: '11111111-1111-4111-8111-111111111111',
        code,
        severity: 'error',
        module: 'sheets',
        operation: 'save',
        stage: 'write-temp',
        message: 'Save failed.',
        recoverable: true,
        actions: ['retry'],
        context: {},
      },
    },
  ]),
]

beforeEach(() => {
  saveWorkbookEdits.mockReset().mockResolvedValue({ status: 'canceled' })
  writeWorkbookRecovery.mockReset().mockResolvedValue({ ok: true })
  ;(globalThis as unknown as { window: unknown }).window = {
    desktopApi: { saveWorkbookEdits, writeWorkbookRecovery },
  }
})

function ctxWith(opts: { dirty: boolean; needsSaveAs?: boolean; pendingReload?: boolean }): {
  ctx: SaveContext
  messages: string[]
  openLazyWorkbook: ReturnType<typeof vi.fn>
} {
  const journal = createEditJournal()
  if (opts.dirty) recordSetRangeValues(journal, 'sheet-1', { 0: { 0: { v: 'edited' } } })
  const messages: string[] = []
  const openLazyWorkbook = vi.fn(() => null as never)
  const setPendingReload = vi.fn((state: { pendingReload: boolean }, pending: boolean) => {
    state.pendingReload = pending
  })
  return {
    messages,
    openLazyWorkbook,
    ctx: {
      univerRef: { current: null },
      lazyWorkbookRef: {
        current: {
          editJournal: journal,
          pendingReload: !!opts.pendingReload,
          recalc: {
            timer: null,
            generation: 0,
            failed: false,
            formulaCells: new Map(),
            overlay: new Map(),
          },
          file: {
            sessionId: '11111111-1111-4111-8111-111111111111',
            needsSaveAs: !!opts.needsSaveAs,
          },
        },
      } as never,
      setMessage: (m: string) => messages.push(m),
      openLazyWorkbook,
      setPendingReload,
    },
  }
}

describe('handleSave recovery mode', () => {
  it.each(dirtySaveOutcomes)(
    'keeps the journal and recovery payload dirty after %s',
    async (_name, result) => {
      saveWorkbookEdits.mockResolvedValueOnce(result)
      const { ctx, openLazyWorkbook } = ctxWith({ dirty: true })
      const state = ctx.lazyWorkbookRef.current!

      await handleSave(ctx, 'save')

      expect(ctx.lazyWorkbookRef.current).toBe(state)
      expect(journalSize(state.editJournal)).toBe(1)
      expect(openLazyWorkbook).not.toHaveBeenCalled()

      await handleSave(ctx, 'recovery')

      expect(writeWorkbookRecovery).toHaveBeenCalledOnce()
      expect(writeWorkbookRecovery.mock.calls[0]![0].edits).toHaveLength(1)
    },
  )

  it('writes a recovery copy and never the opened file', async () => {
    const { ctx, messages } = ctxWith({ dirty: true })
    await handleSave(ctx, 'recovery')
    expect(writeWorkbookRecovery).toHaveBeenCalledTimes(1)
    expect(saveWorkbookEdits).not.toHaveBeenCalled()
    // silent: no status messages for a background copy
    expect(messages).toEqual([])
  })

  it('uses a supplied Workbench serializer instead of the standalone disk IPC', async () => {
    const { ctx } = ctxWith({ dirty: true })
    const workspaceSave = vi.fn().mockResolvedValue({
      status: 'success',
      file: { name: 'workspace.xlsx', entryCount: 1 },
      touchedEntries: ['xl/worksheets/sheet1.xml'],
      warnings: [],
    })
    ctx.saveWorkbookEdits = workspaceSave as never

    await handleSave(ctx, 'save', true)

    expect(workspaceSave).toHaveBeenCalledOnce()
    expect(saveWorkbookEdits).not.toHaveBeenCalled()
  })

  it.each(['SAVE_RELOAD_FAILED', 'SAVE_EXTERNAL_MODIFIED'] as const)(
    'blocks recovery and editing after a committed save returns %s',
    async (code) => {
      saveWorkbookEdits.mockResolvedValueOnce({
        status: 'failed',
        error: {
          id: '11111111-1111-4111-8111-111111111111',
          code,
          severity: 'error',
          module: 'sheets',
          operation: 'save',
          stage: code === 'SAVE_RELOAD_FAILED' ? 'reload' : 'external-check',
          message: 'The saved spreadsheet could not be reloaded.',
          recoverable: true,
          actions: ['retry'],
          targetChanged: true,
          context: {},
        },
      })
      const { ctx } = ctxWith({ dirty: true })
      const state = ctx.lazyWorkbookRef.current!

      await handleSave(ctx, 'save')

      expect(ctx.setPendingReload).toHaveBeenCalledWith(state, true)
      expect(state.pendingReload).toBe(true)
      expect(journalSize(state.editJournal)).toBe(1)

      await handleSave(ctx, 'recovery')

      expect(writeWorkbookRecovery).not.toHaveBeenCalled()
    },
  )

  it('sends the same payload shape the save pipeline gets', async () => {
    const { ctx } = ctxWith({ dirty: true })
    await handleSave(ctx, 'recovery')
    const payload = writeWorkbookRecovery.mock.calls[0]![0] as Record<string, unknown>
    expect(payload.sessionId).toBe('11111111-1111-4111-8111-111111111111')
    // 'recovery' is a renderer-side mode; the main process still sees a normal save request
    expect(payload.mode).toBe('save')
    expect(Array.isArray(payload.edits)).toBe(true)
    expect((payload.edits as unknown[]).length).toBe(1)
    expect(payload).toHaveProperty('structuralOps')
    expect(payload).toHaveProperty('sparklineAdditions')
  })

  it('does nothing when there is nothing pending', async () => {
    const { ctx, messages } = ctxWith({ dirty: false })
    await handleSave(ctx, 'recovery')
    expect(writeWorkbookRecovery).not.toHaveBeenCalled()
    expect(messages).toEqual([])
  })

  it('a failed copy is swallowed (best-effort, never surfaces)', async () => {
    writeWorkbookRecovery.mockRejectedValue(new Error('disk full'))
    const { ctx, messages } = ctxWith({ dirty: true })
    await expect(handleSave(ctx, 'recovery')).resolves.toBeUndefined()
    expect(messages).toEqual([])
  })
})
