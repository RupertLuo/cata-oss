import type { OfficeDiagnostic } from '@genoffice/office-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/export-render', () => ({
  renderSlidesToPngBase64: vi.fn(),
}))

import type { ActionCtx } from '../src/renderer/action-context'
import {
  applySlidesSaveResult,
  flushActiveEdit,
  save,
  saveWorkspaceAfterActiveEdit,
  subscribeWorkspaceCloseSave,
} from '../src/renderer/file-actions'
import { setToastEmitter, type ToastData } from '../src/renderer/components/toast-bus'

function diagnostic(message: string): OfficeDiagnostic {
  return {
    id: 'diagnostic-1',
    code: 'SAVE_SERIALIZE_FAILED',
    severity: 'error',
    module: 'slides',
    operation: 'save',
    stage: 'serialize',
    message,
    recoverable: true,
    actions: ['retry', 'save-as'],
    targetChanged: false,
    context: {},
  }
}

function context(): ActionCtx {
  return {
    slides: [],
    current: 0,
    path: '/old.pptx',
    selectedIds: [],
    editing: null,
    editingCell: null,
    setSlides: vi.fn(),
    setPath: vi.fn(),
    setDirty: vi.fn(),
    setReadOnly: vi.fn(),
    setStatus: vi.fn(),
    setSelectedIds: vi.fn(),
    setEnteredGroupId: vi.fn(),
    setEditing: vi.fn(),
    setEditingCell: vi.fn(),
    editingActiveRef: { current: false },
    flushNotes: vi.fn(async () => undefined),
  } as unknown as ActionCtx
}

afterEach(() => setToastEmitter(null))

describe('applySlidesSaveResult', () => {
  it('keeps cancellation quiet and does not clear dirty state', () => {
    const ctx = context()
    const toasts: ToastData[] = []
    setToastEmitter((toast) => toasts.push(toast))

    expect(applySlidesSaveResult(ctx, { status: 'canceled' }, 'save-as')).toBe(false)
    expect(ctx.setDirty).not.toHaveBeenCalled()
    expect(ctx.setStatus).not.toHaveBeenCalled()
    expect(toasts).toEqual([])
  })

  it('surfaces the structured diagnostic and keeps dirty state on failure', () => {
    const ctx = context()
    const toasts: ToastData[] = []
    setToastEmitter((toast) => toasts.push(toast))

    expect(
      applySlidesSaveResult(
        ctx,
        { status: 'failed', error: diagnostic('Could not serialize this presentation.') },
        'save',
      ),
    ).toBe(false)
    expect(ctx.setDirty).not.toHaveBeenCalled()
    expect(ctx.setStatus).toHaveBeenCalledWith(
      expect.stringContaining('Could not serialize this presentation.'),
    )
    expect(toasts).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('Could not serialize this presentation.'),
        kind: 'error',
      }),
    ])
  })

  it('adopts the returned path and slides before clearing dirty on success', () => {
    const ctx = context()

    expect(
      applySlidesSaveResult(
        ctx,
        {
          status: 'success',
          value: { filePath: '/new.pptx', targetChanged: true, slides: [] },
          warnings: [],
        },
        'save-as',
      ),
    ).toBe(true)
    expect(ctx.setSlides).toHaveBeenCalledWith([])
    expect(ctx.setPath).toHaveBeenCalledWith('/new.pptx')
    expect(ctx.setDirty).toHaveBeenCalledWith(false)
    expect(ctx.setReadOnly).toHaveBeenCalledWith(false)
  })
})

describe('save', () => {
  it('fails closed when an active overlay cannot be committed', async () => {
    const ctx = context()
    ctx.editingActiveRef.current = true
    const saveIpc = vi.fn()
    Object.defineProperty(window, 'slidesApi', {
      configurable: true,
      value: { save: saveIpc },
    })

    await expect(save(ctx)).resolves.toBe(false)
    expect(saveIpc).not.toHaveBeenCalled()
  })

  it('blurs an active text overlay and waits for its commit', async () => {
    const ctx = context()
    ctx.editingActiveRef.current = true
    const overlay = document.createElement('div')
    overlay.tabIndex = -1
    Object.defineProperty(overlay, 'isContentEditable', { value: true })
    overlay.addEventListener('blur', () => {
      ctx.editingActiveRef.current = false
    })
    document.body.append(overlay)
    overlay.focus()

    await expect(flushActiveEdit(ctx)).resolves.toBe(true)
    expect(document.activeElement).not.toBe(overlay)
    overlay.remove()
  })

  it('lets a renderer caller request an external-change overwrite without an unhandled rejection', async () => {
    const ctx = context()
    const saveIpc = vi.fn(async () => ({
      status: 'success' as const,
      value: { filePath: '/old.pptx', targetChanged: true, slides: [] },
      warnings: [],
    }))
    Object.defineProperty(window, 'slidesApi', {
      configurable: true,
      value: { save: saveIpc },
    })

    await expect(save(ctx, false, { overwriteExternal: true })).resolves.toBe(true)
    expect(saveIpc).toHaveBeenCalledWith({ overwriteExternal: true })
  })
})

describe('Workbench overlay save flow', () => {
  it('commits an active overlay before notes and the workspace write', async () => {
    const order: string[] = []

    await expect(
      saveWorkspaceAfterActiveEdit({
        flushActiveEdit: async () => {
          order.push('flush-overlay')
          return true
        },
        flushNotes: async () => {
          order.push('flush-notes')
        },
        saveWorkspace: async () => {
          order.push('save-workspace')
        },
      }),
    ).resolves.toBe(true)

    expect(order).toEqual(['flush-overlay', 'flush-notes', 'save-workspace'])
  })

  it('does not write the workspace when the active text or table overlay cannot flush', async () => {
    const flushNotes = vi.fn()
    const saveWorkspace = vi.fn()

    await expect(
      saveWorkspaceAfterActiveEdit({
        flushActiveEdit: async () => false,
        flushNotes,
        saveWorkspace,
      }),
    ).resolves.toBe(false)

    expect(flushNotes).not.toHaveBeenCalled()
    expect(saveWorkspace).not.toHaveBeenCalled()
  })

  it('reports a rejected active-overlay close save to Main without writing', async () => {
    let onCloseSaveRequest: (() => void) | undefined
    const reportCloseSaveResult = vi.fn()
    const flushNotes = vi.fn()
    const saveWorkspace = vi.fn()

    const unsubscribe = subscribeWorkspaceCloseSave(
      {
        onCloseSaveRequest(listener) {
          onCloseSaveRequest = listener
          return vi.fn()
        },
        reportCloseSaveResult,
      },
      () =>
        saveWorkspaceAfterActiveEdit({
          flushActiveEdit: async () => false,
          flushNotes,
          saveWorkspace,
        }),
    )

    onCloseSaveRequest?.()
    await vi.waitFor(() => expect(reportCloseSaveResult).toHaveBeenCalledWith(false))
    expect(flushNotes).not.toHaveBeenCalled()
    expect(saveWorkspace).not.toHaveBeenCalled()
    unsubscribe()
  })
})
