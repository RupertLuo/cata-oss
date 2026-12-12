import { canceled, failed, makeDiagnostic, success } from '@genoffice/office-runtime'
import { describe, expect, it, vi } from 'vitest'
import { resolveExistingSaveResult } from '../src/renderer/external-save-resolution'

const conflict = () =>
  failed(
    makeDiagnostic({
      code: 'SAVE_EXTERNAL_MODIFIED',
      severity: 'error',
      module: 'docs',
      operation: 'save',
      stage: 'external-check',
      message: 'The file changed outside the editor.',
      recoverable: true,
      actions: ['reload', 'save-as', 'overwrite'],
      targetChanged: false,
    }),
  )

function harness(action: 'reload' | 'save-as' | 'overwrite' | 'cancel') {
  return {
    chooseAction: vi.fn(async () => action),
    reload: vi.fn(async () => undefined),
    saveAs: vi.fn(async () => success({ filePath: 'copy.docx', targetChanged: true })),
    overwrite: vi.fn(async () => success({ filePath: 'report.docx', targetChanged: true })),
  }
}

describe('resolveExistingSaveResult', () => {
  it('returns an autosave conflict unchanged and never prompts or overwrites', async () => {
    const deps = harness('overwrite')
    const initial = conflict()
    const result = await resolveExistingSaveResult(initial, true, deps)
    expect(result).toEqual({ kind: 'result', result: initial })
    expect(deps.chooseAction).not.toHaveBeenCalled()
    expect(deps.overwrite).not.toHaveBeenCalled()
  })

  it('overwrites only after the explicit overwrite choice', async () => {
    const deps = harness('overwrite')
    await expect(resolveExistingSaveResult(conflict(), false, deps)).resolves.toEqual({
      kind: 'result',
      result: success({ filePath: 'report.docx', targetChanged: true }),
    })
    expect(deps.chooseAction).toHaveBeenCalledOnce()
    expect(deps.overwrite).toHaveBeenCalledOnce()
    expect(deps.saveAs).not.toHaveBeenCalled()
  })

  it('routes Reload and Save As without overwriting', async () => {
    const reloadDeps = harness('reload')
    await expect(resolveExistingSaveResult(conflict(), false, reloadDeps)).resolves.toEqual({
      kind: 'reloaded',
    })
    expect(reloadDeps.reload).toHaveBeenCalledOnce()
    expect(reloadDeps.overwrite).not.toHaveBeenCalled()

    const saveAsDeps = harness('save-as')
    const result = await resolveExistingSaveResult(conflict(), false, saveAsDeps)
    expect(result.kind).toBe('result')
    expect(saveAsDeps.saveAs).toHaveBeenCalledOnce()
    expect(saveAsDeps.overwrite).not.toHaveBeenCalled()
  })

  it('maps Cancel to a structured cancellation and leaves other failures unchanged', async () => {
    const cancelDeps = harness('cancel')
    await expect(resolveExistingSaveResult(conflict(), false, cancelDeps)).resolves.toEqual({
      kind: 'result',
      result: canceled(),
    })

    const ordinary = failed(
      makeDiagnostic({
        code: 'SAVE_REPLACE_FAILED',
        severity: 'error',
        module: 'docs',
        operation: 'save',
        stage: 'replace-target',
        message: 'Save failed.',
        recoverable: true,
        actions: ['retry'],
        targetChanged: false,
      }),
    )
    const ordinaryDeps = harness('overwrite')
    await expect(resolveExistingSaveResult(ordinary, false, ordinaryDeps)).resolves.toEqual({
      kind: 'result',
      result: ordinary,
    })
    expect(ordinaryDeps.chooseAction).not.toHaveBeenCalled()
  })
})
