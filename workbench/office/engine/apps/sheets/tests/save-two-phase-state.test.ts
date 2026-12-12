import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { OfficeDiagnostic } from '@genoffice/office-runtime'
import type { WorkbookFile, WorkbookPivotAdd, WorkbookTableAdd } from '../src/shared/desktop-api'
import { createEditJournal, journalSize, type EditJournal } from '../src/renderer/edit-journal'
import { handleSave, type SaveContext } from '../src/renderer/save-actions'
import { installSplitSaveReplay, type SplitSaveReplay } from '../src/renderer/split-save-replay'
import type { LazyWorkbookState } from '../src/renderer/univer-state'
import type { WorkbookOpenOptions } from '../src/renderer/workbook-save-view'

const saveWorkbookEdits = vi.fn()
const writeWorkbookRecovery = vi.fn()

beforeEach(() => {
  saveWorkbookEdits.mockReset()
  writeWorkbookRecovery.mockReset().mockResolvedValue({ ok: true })
  ;(globalThis as unknown as { window: unknown }).window = {
    desktopApi: {
      saveWorkbookEdits,
      writeWorkbookRecovery,
      closeWorkbook: vi.fn().mockResolvedValue(undefined),
    },
  }
})

describe('two-phase save state', () => {
  it('keeps App wired to the same production replay installer used by these tests', async () => {
    const appSource = await readFile(
      fileURLToPath(new URL('../src/renderer/App.tsx', import.meta.url)),
      'utf8',
    )

    expect(appSource).toContain('installSplitSaveReplay(opened, replay)')
    expect(appSource).not.toContain('seedSplitSaveJournal(')
    expect(appSource).not.toContain('applySplitSaveReplayToFile(')
  })

  it('uses the sender-bound workspace API instead of an HTTP replica stream', async () => {
    const appSource = await readFile(
      fileURLToPath(new URL('../src/renderer/App.tsx', import.meta.url)),
      'utf8',
    )

    expect(appSource).toContain('window.cataOfficeWorkspace.load()')
    expect(appSource).toContain('window.cataOfficeWorkspace.save({')
    expect(appSource).not.toContain('HttpReplicaTransport')
    expect(appSource).not.toContain('SheetsReplicaSession')
  })

  it.each([
    ['canceled', { status: 'canceled' }],
    ['failed', { status: 'failed', error: failedDiagnostic() }],
    ['thrown', new Error('phase two transport failed')],
  ] as const)(
    'keeps the phase-one base and held journal when phase two is %s',
    async (_name, second) => {
      const fixture = saveFixture()
      saveWorkbookEdits.mockResolvedValueOnce(saveSuccess(phaseOneFile()))
      if (second instanceof Error) saveWorkbookEdits.mockRejectedValueOnce(second)
      else saveWorkbookEdits.mockResolvedValueOnce(second)

      await handleSave(fixture.ctx, 'save', true)

      expect(fixture.installs).toHaveLength(1)
      expect(fixture.ref.current?.file.sessionId).toBe(phaseOneFile().sessionId)
      expect(fixture.ref.current?.editJournal.tableAdds).toEqual([heldTable()])
      expect(fixture.ref.current?.editJournal.pivotAdds).toEqual([heldPivot()])
      expect(fixture.ref.current?.editJournal.definedNames.dirty).toBe(true)
      expect(fixture.ref.current?.file.definedNames).toEqual([
        { name: 'HeldName', formula: 'Sheet1!$A$1' },
      ])
      expect(journalSize(fixture.ref.current!.editJournal)).toBe(3)
      expect(saveWorkbookEdits).toHaveBeenCalledTimes(2)
      expect(saveWorkbookEdits.mock.calls[0]![0]).toMatchObject({
        tableAdditions: [],
        pivotAdditions: [],
        definedNamesState: null,
      })
      expect(saveWorkbookEdits.mock.calls[1]![0]).toMatchObject({
        sessionId: phaseOneFile().sessionId,
        tableAdditions: [heldTable()],
        pivotAdditions: [heldPivot()],
        definedNamesState: {
          names: [{ name: 'HeldName', formula: 'Sheet1!$A$1' }],
          preserveNames: [],
        },
      })
    },
  )

  it('clears held state only after phase two succeeds', async () => {
    const fixture = saveFixture()
    saveWorkbookEdits
      .mockResolvedValueOnce(saveSuccess(phaseOneFile()))
      .mockResolvedValueOnce(saveSuccess(finalFile()))

    await handleSave(fixture.ctx, 'save', true)

    expect(fixture.installs).toHaveLength(2)
    expect(fixture.installs[0]?.replay).toMatchObject({
      tableAdditions: [heldTable()],
      pivotAdditions: [heldPivot()],
    })
    expect(fixture.installs[1]?.replay).toBeUndefined()
    expect(fixture.installs.map((entry) => entry.options)).toEqual([
      { preserveView: true }, { preserveView: true },
    ])
    expect(fixture.ref.current?.file.sessionId).toBe(finalFile().sessionId)
    expect(journalSize(fixture.ref.current!.editJournal)).toBe(0)
  })

  it('locks the phase-one state and preserves held work when committed phase two cannot reload', async () => {
    const fixture = saveFixture()
    saveWorkbookEdits
      .mockResolvedValueOnce(saveSuccess(phaseOneFile()))
      .mockResolvedValueOnce({ status: 'failed', error: reloadFailedDiagnostic() })

    await handleSave(fixture.ctx, 'save', true)

    const pendingState = fixture.ref.current!
    expect(pendingState.file.sessionId).toBe(phaseOneFile().sessionId)
    expect(pendingState.pendingReload).toBe(true)
    expect(fixture.setPendingReload).toHaveBeenCalledWith(pendingState, true)
    expect(fixture.setEditable).toHaveBeenCalledWith(false)
    expect(journalSize(pendingState.editJournal)).toBe(3)

    await handleSave(fixture.ctx, 'recovery')
    expect(writeWorkbookRecovery).not.toHaveBeenCalled()

    saveWorkbookEdits.mockResolvedValueOnce(saveSuccess(finalFile()))
    await handleSave(fixture.ctx, 'save', true)

    expect(saveWorkbookEdits).toHaveBeenCalledTimes(3)
    expect(fixture.ref.current?.file.sessionId).toBe(finalFile().sessionId)
    expect(fixture.ref.current?.pendingReload).toBe(false)
    expect(journalSize(fixture.ref.current!.editJournal)).toBe(0)
  })
})

function saveFixture(): {
  ctx: SaveContext
  ref: { current: LazyWorkbookState | null }
  installs: Array<{ file: WorkbookFile; replay?: SplitSaveReplay; options?: WorkbookOpenOptions }>
  setPendingReload: ReturnType<typeof vi.fn>
  setEditable: ReturnType<typeof vi.fn>
} {
  const journal = createEditJournal()
  journal.structuralOps.set('sheet-1', [{ kind: 'insert-rows', index: 1, count: 1 }])
  journal.tableAdds.push(heldTable())
  journal.pivotAdds.push(heldPivot())
  journal.definedNames.dirty = true
  const ref: { current: LazyWorkbookState | null } = {
    current: minimalState(initialFile(), journal),
  }
  const installs: Array<{ file: WorkbookFile; replay?: SplitSaveReplay; options?: WorkbookOpenOptions }> = []
  const setEditable = vi.fn()
  const setPendingReload = vi.fn((state: LazyWorkbookState, pending: boolean) => {
    state.pendingReload = pending
    setEditable(!pending)
  })
  const runtime = {
    univerAPI: {
      getActiveWorkbook: () => ({
        getDefinedNames: () => [
          {
            getName: () => 'HeldName',
            getFormulaOrRefString: () => '=Sheet1!$A$1',
            getLocalSheetId: () => 'AllDefaultWorkbook',
          },
        ],
        setEditable,
      }),
    },
  }
  return {
    ref,
    installs,
    setEditable,
    setPendingReload,
    ctx: {
      univerRef: { current: runtime as never },
      lazyWorkbookRef: ref,
      setMessage: vi.fn(),
      setPendingReload,
      openLazyWorkbook: (file, replay, options) => {
        installs.push({ file, ...(replay === undefined ? {} : { replay }), ...(options === undefined ? {} : { options }) })
        const installed = installSplitSaveReplay(file, replay)
        const state = minimalState(
          installed.file,
          installed.editJournal,
          installed.uninstalledDefinedNames,
        )
        ref.current = state
        return state
      },
    },
  }
}

function minimalState(
  file: WorkbookFile,
  editJournal: EditJournal,
  uninstalledDefinedNames = new Set<string>(),
): LazyWorkbookState {
  return {
    pendingReload: false,
    file,
    editJournal,
    uninstalledDefinedNames,
    recalc: { overlay: new Map() },
  } as never
}

function heldTable(): WorkbookTableAdd {
  return {
    sheetId: 'sheet-1',
    area: { startRow: 0, endRow: 2, startColumn: 0, endColumn: 1 },
    name: 'HeldTable',
    columnNames: ['Name', 'Value'],
    bandedRows: true,
  }
}

function heldPivot(): WorkbookPivotAdd {
  return {
    sheetId: 'sheet-1',
    sourceSheetId: 'sheet-1',
    sourceArea: { startRow: 0, endRow: 3, startColumn: 0, endColumn: 1 },
    location: { startRow: 5, endRow: 8, startColumn: 0, endColumn: 1 },
    name: 'HeldPivot',
    fieldNames: ['Name', 'Value'],
    rowFieldIndices: [0],
    rowItems: ['A'],
    values: [{ fieldIndex: 1, agg: 'sum' }],
  }
}

function saveSuccess(file: WorkbookFile) {
  return { status: 'success' as const, file, touchedEntries: ['xl/workbook.xml'], warnings: [] }
}

function failedDiagnostic(): OfficeDiagnostic {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    code: 'SIDECAR_REQUEST_FAILED',
    severity: 'error',
    module: 'sheets',
    operation: 'save',
    stage: 'sidecar',
    message: 'Phase two failed.',
    recoverable: false,
    actions: [],
    context: {},
  }
}

function reloadFailedDiagnostic(): OfficeDiagnostic {
  return {
    ...failedDiagnostic(),
    code: 'SAVE_RELOAD_FAILED',
    stage: 'reload',
    message: 'The spreadsheet was saved but could not be reopened.',
    recoverable: true,
    actions: ['retry'],
    targetChanged: true,
  }
}

function initialFile(): WorkbookFile {
  return workbookFile('11111111-1111-4111-8111-111111111111', 'initial.xlsx')
}

function phaseOneFile(): WorkbookFile {
  return workbookFile('22222222-2222-4222-8222-222222222222', 'phase-one.xlsx')
}

function finalFile(): WorkbookFile {
  return workbookFile('33333333-3333-4333-8333-333333333333', 'final.xlsx')
}

function workbookFile(sessionId: string, name: string): WorkbookFile {
  return {
    sessionId,
    name,
    path: name,
    sha256: 'a'.repeat(64),
    entryCount: 3,
    sheets: [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        rowCount: 20,
        columnCount: 5,
        columnWidths: [],
        defaultRowHeight: null,
        defaultColumnWidth: null,
        freeze: null,
        hidden: false,
        tabColor: null,
        showGridLines: true,
        tables: [],
        comments: [],
        pivotRanges: [],
        pivotTables: [],
        sparklines: [],
      },
    ],
    styles: [],
    dxfStyles: [],
    visuals: [],
    definedNames: [],
    readOnly: false,
  }
}
