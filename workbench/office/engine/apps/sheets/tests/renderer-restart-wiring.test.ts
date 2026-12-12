import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import {
  createRestartLazyState,
  restartAppWorkbookSession,
} from '../src/renderer/restart-hydration'
import { createEditJournal } from '../src/renderer/edit-journal'
import { journalSize } from '../src/renderer/edit-journal'
import * as univerSync from '../src/renderer/univer-sync'
import type { WorkbookFile } from '../src/shared/desktop-api'
import type { UniverRuntime } from '../src/renderer/univer-state'

describe('production App workbook restart hydration', () => {
  it('installs a fresh base/caches and rolls a partial non-idempotent install back before retry', async () => {
    const journal = createEditJournal()
    journal.structuralOps.set('sheet-1', [{ kind: 'insert-rows', index: 1, count: 1 }])
    const oldFile = workbookFile('11111111-1111-4111-8111-111111111111', 'a')
    const freshFile = workbookFile('22222222-2222-4222-8222-222222222222', 'b')
    const oldState = createRestartLazyState(oldFile, journal, 1)
    oldState.loadedRanges.set('sheet-1', {
      startRow: 0,
      endRow: 1,
      startColumn: 0,
      endColumn: 0,
    })
    const stateRef = { current: oldState }
    let visible = { id: 'file-a', name: 'book.xlsx', rows: ['header', 'inserted-once'] }
    let failFreshInstall = true
    const install = vi.fn((snapshot: typeof visible) => {
      visible = structuredClone(snapshot)
      if (snapshot.id === `file-${freshFile.sha256}` && failFreshInstall) {
        failFreshInstall = false
        visible.rows.push('partial-duplicate')
        throw new Error('partial Univer createWorkbook failure')
      }
    })
    const seen = new Set<string>()
    const setters = {
      setEditable: vi.fn(),
      setWorkbookFile: vi.fn(),
      setPendingEdits: vi.fn(),
      setRevision: vi.fn(),
    }
    const payload = { previousSessionId: oldFile.sessionId, file: freshFile }
    const createFreshWorkbookSnapshot = vi.fn((file: WorkbookFile) => ({
      id: `file-${file.sha256}`,
      name: file.name,
      rows: ['inserted-once'],
    }))
    const afterFreshInstall = vi.fn()

    const failed = await restartAppWorkbookSession({
      stateRef,
      payload,
      seen,
      captureVisibleWorkbook: () => structuredClone(visible),
      installVisibleWorkbook: install,
      createFreshWorkbookSnapshot,
      afterFreshInstall,
      ...setters,
    })

    expect(failed.status).toBe('failed')
    expect(stateRef.current.file).toBe(oldFile)
    expect(stateRef.current.editJournal).toBe(journal)
    expect(visible.rows).toEqual(['header', 'inserted-once'])
    expect(seen.size).toBe(0)

    const installed = await restartAppWorkbookSession({
      stateRef,
      payload,
      seen,
      captureVisibleWorkbook: () => structuredClone(visible),
      installVisibleWorkbook: install,
      createFreshWorkbookSnapshot,
      afterFreshInstall,
      ...setters,
    })

    expect(installed.status).toBe('installed')
    expect(stateRef.current.file).toBe(freshFile)
    expect(stateRef.current.editJournal).toBe(journal)
    expect(stateRef.current.loadedRanges.size).toBe(0)
    expect(stateRef.current.generation).toBe(2)
    expect(stateRef.current.showFormulaSheets).toEqual(new Set(['sheet-1']))
    expect(stateRef.current.editJournal.structuralOps.get('sheet-1')).toEqual([
      { kind: 'insert-rows', index: 1, count: 1 },
    ])
    expect(visible).toEqual({
      id: `file-${freshFile.sha256}`,
      name: 'book.xlsx',
      rows: ['inserted-once'],
    })
    expect(createFreshWorkbookSnapshot).toHaveBeenCalledTimes(2)
    expect(afterFreshInstall).toHaveBeenCalledOnce()
    expect(afterFreshInstall.mock.calls[0]?.[0].editJournal).toBe(journal)
    expect(setters.setWorkbookFile).toHaveBeenCalledWith(freshFile)
    expect(setters.setPendingEdits).toHaveBeenLastCalledWith(1)
  })

  it('is the implementation wired by App rather than a test-only helper', async () => {
    const source = await readFile(
      fileURLToPath(new URL('../src/renderer/App.tsx', import.meta.url)),
      'utf8',
    )

    expect(source).toContain('restartAppWorkbookSession({')
    expect(source).toContain('.reportSessionRestartHydrationFailed(')
    expect(source).not.toContain('commit: () => undefined')
    expect(source).not.toContain('if (state.pendingReload)')
  })

  it('retries the same pendingReload id transactionally and clears the journal only after install', async () => {
    const journal = createEditJournal()
    journal.cells.set(
      'sheet-1',
      new Map([['0:0', { row: 0, column: 0, hasValue: true, value: 'committed' }]]),
    )
    const oldFile = workbookFile('11111111-1111-4111-8111-111111111111', 'a')
    const freshFile = workbookFile('22222222-2222-4222-8222-222222222222', 'b')
    const oldState = createRestartLazyState(oldFile, journal, 1)
    oldState.pendingReload = true
    const stateRef = { current: oldState }
    const seen = new Set<string>()
    let visible = { id: oldFile.sessionId }
    let fail = true
    const options = {
      stateRef,
      payload: { previousSessionId: oldFile.sessionId, file: freshFile },
      seen,
      captureVisibleWorkbook: () => ({ ...visible }),
      createFreshWorkbookSnapshot: () => ({ id: freshFile.sessionId }),
      installVisibleWorkbook: (snapshot: { id: string }) => {
        visible = { ...snapshot }
        if (snapshot.id === freshFile.sessionId && fail) {
          fail = false
          throw new Error('install failed')
        }
      },
      setEditable: vi.fn(),
      setWorkbookFile: vi.fn(),
      setPendingEdits: vi.fn(),
      setRevision: vi.fn(),
    }

    await expect(restartAppWorkbookSession(options)).resolves.toEqual({ status: 'failed' })
    expect(stateRef.current.file).toBe(oldFile)
    expect(stateRef.current.restartState).toBe('failed')
    expect(stateRef.current.pendingReload).toBe(true)
    expect(journalSize(stateRef.current.editJournal)).toBe(1)
    expect(seen.size).toBe(0)

    await expect(restartAppWorkbookSession(options)).resolves.toEqual({ status: 'installed' })
    expect(stateRef.current.pendingReload).toBe(false)
    expect(journalSize(stateRef.current.editJournal)).toBe(0)
    expect(seen).toEqual(new Set([oldFile.sessionId]))
  })

  it('builds restart snapshots from fresh file metadata rather than the old workbook snapshot', () => {
    const build = (
      univerSync as typeof univerSync & {
        createRestartWorkbookSnapshot?: (
          file: WorkbookFile,
          journal: ReturnType<typeof createEditJournal>,
        ) => unknown
      }
    ).createRestartWorkbookSnapshot

    expect(build).toBeTypeOf('function')
    const journal = createEditJournal()
    journal.cells.set(
      'sheet-1',
      new Map([['1:0', { row: 1, column: 0, hasValue: true, value: 'journal-only' }]]),
    )
    const fresh = build!(workbookFile('22222222-2222-4222-8222-222222222222', 'f'), journal) as {
      id: string
      sheets: Record<string, { cellData: Record<number, Record<number, { v?: unknown }>> }>
    }
    expect(fresh.id).toBe(`file-${'f'.repeat(64)}`)
    expect(fresh.sheets['sheet-1']?.cellData[0]?.[0]).toBeUndefined()
    expect(fresh.sheets['sheet-1']?.cellData[1]?.[0]?.v).toBe('journal-only')
  })

  it('recreates a duplicated sheet from the fresh source skeleton and captured live content', () => {
    const journal = createEditJournal()
    journal.sheets.added.set('sheet-copy', { name: 'Copy', sourceSheetId: 'sheet-1' })
    journal.structuralOps.set('sheet-copy', [{ kind: 'insert-rows', index: 1, count: 1 }])
    journal.cells.set(
      'sheet-copy',
      new Map([
        ['0:0', { row: 0, column: 0, hasValue: true, value: 'final-value' }],
        [
          '1:0',
          {
            row: 1,
            column: 0,
            hasValue: false,
            value: null,
            style: { bold: true },
          },
        ],
        [
          '2:0',
          {
            row: 2,
            column: 0,
            hasValue: true,
            value: 2,
            formula: '=1+1',
            style: { bold: true },
          },
        ],
      ]),
    )
    const replay = {
      sheetOrder: [],
      addedSheetSnapshots: new Map([
        [
          'sheet-copy',
          {
            id: 'sheet-copy',
            name: 'Copy',
            rowCount: 3,
            columnCount: 1,
            columnData: {},
            cellData: {
              0: { 0: { v: 'final-value', s: { bl: 1 } } },
              1: { 0: { v: 'kept-value', s: { bl: 1 } } },
              2: { 0: { f: '=1+1', v: 2, s: { bl: 1 } } },
            },
          },
        ],
      ]),
      sheetProtections: new Map(),
      filterStates: [],
      cfStates: [],
      dvStates: [],
      noteStates: [],
      definedNamesState: null,
    } as unknown as Parameters<typeof univerSync.createRestartWorkbookSnapshot>[2]

    const snapshot = univerSync.createRestartWorkbookSnapshot(
      workbookFile('22222222-2222-4222-8222-222222222222', 'b'),
      journal,
      replay,
    )

    expect(snapshot.sheets['sheet-copy']).toMatchObject({
      id: 'sheet-copy',
      name: 'Copy',
      rowCount: 3,
      showGridlines: 1,
      cellData: {
        0: { 0: { v: 'final-value', s: { bl: 1 } } },
        1: { 0: { v: 'kept-value', s: { bl: 1 } } },
        2: { 0: { f: '=1+1', v: 2, s: { bl: 1 } } },
      },
    })
  })

  it('does not let a concurrent late generation overwrite the first installed restart', async () => {
    const journal = createEditJournal()
    const oldFile = workbookFile('11111111-1111-4111-8111-111111111111', 'a')
    const firstFresh = workbookFile('22222222-2222-4222-8222-222222222222', 'b')
    const lateFresh = workbookFile('33333333-3333-4333-8333-333333333333', 'c')
    const stateRef = { current: createRestartLazyState(oldFile, journal, 1) }
    let visible = { id: `file-${oldFile.sha256}`, name: oldFile.name, rows: ['once'] }
    const seen = new Set<string>()
    const options = {
      stateRef,
      seen,
      captureVisibleWorkbook: () => structuredClone(visible),
      createFreshWorkbookSnapshot: (file: WorkbookFile) => ({
        id: `file-${file.sha256}`,
        name: file.name,
        rows: ['once'],
      }),
      installVisibleWorkbook: (snapshot: typeof visible) => {
        visible = structuredClone(snapshot)
      },
      setEditable: vi.fn(),
      setWorkbookFile: vi.fn(),
      setPendingEdits: vi.fn(),
      setRevision: vi.fn(),
    }

    const first = restartAppWorkbookSession({
      ...options,
      payload: { previousSessionId: oldFile.sessionId, file: firstFresh },
    })
    const late = restartAppWorkbookSession({
      ...options,
      payload: { previousSessionId: oldFile.sessionId, file: lateFresh },
    })

    await expect(first).resolves.toEqual({ status: 'installed' })
    await expect(late).resolves.toEqual({ status: 'ignored' })
    expect(stateRef.current.file).toBe(firstFresh)
    expect(visible.id).toBe(`file-${firstFresh.sha256}`)
  })

  it('captures every live-model domain before the old workbook is disposed', () => {
    const journal = createEditJournal()
    journal.sheets.orderDirty = true
    journal.filterDirty.add('sheet-1')
    journal.cfDirty.add('sheet-1')
    journal.dvDirty.add('sheet-1')
    journal.noteDirty.add('sheet-1')
    journal.definedNames.dirty = true
    const state = createRestartLazyState(
      workbookFile('11111111-1111-4111-8111-111111111111', 'a'),
      journal,
      1,
    )
    state.filterOrigins.set('sheet-1', {
      origin: 'worksheet',
      range: { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
    })
    state.sheetProtections.set('sheet-1', { protected: true, hasPassword: false })
    state.uninstalledDefinedNames.add('LegacyName')
    const filterRange = {
      getRow: () => 0,
      getColumn: () => 0,
      getHeight: () => 3,
      getWidth: () => 2,
    }
    const worksheet = {
      getFilter: () => ({
        getRange: () => filterRange,
        getColumnFilterCriteria: (column: number) =>
          column === 1 ? { filters: { filters: ['kept'] } } : null,
        getFilteredOutRows: () => [2],
      }),
      getConditionalFormattingRules: () => [
        {
          ranges: [{ startRow: 0, startColumn: 0, endRow: 0, endColumn: 0 }],
          stopIfTrue: true,
          rule: { type: 'highlightCell', subType: 'uniqueValues' },
        },
      ],
      getDataValidations: () => [
        {
          rule: {
            uid: 'dv-1',
            type: 'whole',
            ranges: [{ startRow: 1, startColumn: 0, endRow: 1, endColumn: 0 }],
          },
        },
      ],
      getNotes: () => [{ row: 1, col: 0, note: 'Alice:\nrestart-safe' }],
    }
    const workbook = {
      getSheets: () => [{ getSheetId: () => 'sheet-1' }],
      getSheetBySheetId: (sheetId: string) => (sheetId === 'sheet-1' ? worksheet : null),
      getDefinedNames: () => [
        {
          getName: () => 'LiveName',
          getFormulaOrRefString: () => '=Sheet1!$A$1',
          getLocalSheetId: () => 'AllDefaultWorkbook',
        },
      ],
    }
    const runtime = {
      univerAPI: { getActiveWorkbook: () => workbook },
    } as unknown as UniverRuntime

    const replay = univerSync.captureRendererRestartReplay(runtime, state)

    expect(replay.sheetOrder).toEqual(['sheet-1'])
    expect(replay.sheetProtections).toEqual(
      new Map([['sheet-1', { protected: true, hasPassword: false }]]),
    )
    expect(replay.filterStates[0]).toMatchObject({ sheetId: 'sheet-1', hiddenRows: [2] })
    expect(replay.cfStates[0]?.rules).toHaveLength(1)
    expect(replay.dvStates[0]?.rules[0]?.rule).toMatchObject({ uid: 'dv-1', type: 'whole' })
    expect(replay.noteStates[0]?.notes).toEqual([
      { row: 1, column: 0, author: 'Alice', text: 'restart-safe' },
    ])
    expect(replay.definedNamesState).toEqual({
      names: [{ name: 'LiveName', formula: 'Sheet1!$A$1' }],
      preserveNames: ['LegacyName'],
    })
  })

  it('does not replay already-committed live models during pendingReload hydration', () => {
    const journal = createEditJournal()
    journal.sheets.orderDirty = true
    journal.filterDirty.add('sheet-1')
    journal.cfDirty.add('sheet-1')
    journal.dvDirty.add('sheet-1')
    journal.noteDirty.add('sheet-1')
    journal.definedNames.dirty = true
    const state = createRestartLazyState(
      workbookFile('11111111-1111-4111-8111-111111111111', 'a'),
      journal,
      1,
    )
    state.pendingReload = true
    state.sheetProtections.set('sheet-1', { protected: true, hasPassword: false })
    const runtime = {
      univerAPI: {
        getActiveWorkbook: () => {
          throw new Error('pendingReload must not inspect the stale live model')
        },
      },
    } as unknown as UniverRuntime

    expect(univerSync.captureRendererRestartReplay(runtime, state)).toEqual({
      sheetOrder: [],
      addedSheetSnapshots: new Map(),
      sheetProtections: new Map(),
      filterStates: [],
      cfStates: [],
      dvStates: [],
      noteStates: [],
      definedNamesState: null,
    })
  })

  it('fails closed when a dirty live-model sheet cannot be captured', () => {
    const journal = createEditJournal()
    journal.cfDirty.add('sheet-1')
    const state = createRestartLazyState(
      workbookFile('11111111-1111-4111-8111-111111111111', 'a'),
      journal,
      1,
    )
    const runtime = {
      univerAPI: {
        getActiveWorkbook: () => ({
          getSheets: () => [],
          getSheetBySheetId: () => null,
          getDefinedNames: () => [],
        }),
      },
    } as unknown as UniverRuntime

    expect(() => univerSync.captureRendererRestartReplay(runtime, state)).toThrow(
      'conditional formatting',
    )
  })

  it('rejects partial or duplicate dirty sheet-order captures', () => {
    const journal = createEditJournal()
    journal.sheets.orderDirty = true
    const state = createRestartLazyState(
      workbookFile('11111111-1111-4111-8111-111111111111', 'a'),
      journal,
      1,
    )
    const runtime = {
      univerAPI: {
        getActiveWorkbook: () => ({
          getSheets: () => [{ getSheetId: () => 'sheet-1' }, { getSheetId: () => 'sheet-1' }],
          getSheetBySheetId: () => null,
          getDefinedNames: () => [],
        }),
      },
    } as unknown as UniverRuntime

    expect(() => univerSync.captureRendererRestartReplay(runtime, state)).toThrow(
      'exact dirty sheet order',
    )
  })

  it('installs captured live models through production replay mappings', () => {
    const journal = createEditJournal()
    journal.hyperlinks.set('sheet-1', new Map([['0:0', 'https://example.com']]))
    journal.tableAdds.push({
      sheetId: 'sheet-1',
      name: 'AddedTable',
      area: { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
    } as never)
    const file = workbookFile('22222222-2222-4222-8222-222222222222', 'b')
    const state = createRestartLazyState(file, journal, 2)
    const setCriteria = vi.fn()
    const addCf = vi.fn()
    const addTable = vi.fn().mockResolvedValue(undefined)
    const createNote = vi.fn()
    const setValue = vi.fn()
    const insertName = vi.fn()
    const syncExecuteCommand = vi.fn(() => true)
    const filter = { setColumnFilterCriteria: setCriteria }
    const worksheet = {
      getRange: () => ({
        createFilter: vi.fn(),
        createOrUpdateNote: createNote,
        setValue,
      }),
      getFilter: () => filter,
      addConditionalFormattingRule: addCf,
      addTable,
    }
    const workbook = {
      getId: () => `file-${file.sha256}`,
      getSheetBySheetId: (sheetId: string) => (sheetId === 'sheet-1' ? worksheet : null),
      newDefinedNameBuilder: () => ({ load: (value: unknown) => ({ build: () => value }) }),
      insertDefinedNameBuilder: insertName,
    }
    const runtime = {
      univerAPI: {
        getActiveWorkbook: () => workbook,
        syncExecuteCommand,
      },
    } as unknown as UniverRuntime
    const replay: Parameters<typeof univerSync.applyRendererRestartReplay>[2] = {
      sheetOrder: [],
      addedSheetSnapshots: new Map(),
      sheetProtections: new Map([['sheet-1', { protected: true, hasPassword: false }]]),
      filterStates: [
        {
          sheetId: 'sheet-1',
          filter: {
            range: { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
            columns: [
              {
                colId: 1,
                values: ['kept'],
                blank: true,
                customs: { and: true, filters: [{ val: '10', operator: 'greaterThan' }] },
              },
            ],
          },
          hiddenRows: [2],
          visibilityRange: { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
        },
      ],
      cfStates: [
        {
          sheetId: 'sheet-1',
          rules: [
            {
              ranges: [{ startRow: 0, startColumn: 0, endRow: 0, endColumn: 0 }],
              stopIfTrue: true,
              rule: { type: 'highlightCell', subType: 'uniqueValues' },
            },
          ],
        },
      ],
      dvStates: [
        {
          sheetId: 'sheet-1',
          rules: [
            {
              ranges: [{ startRow: 1, startColumn: 0, endRow: 1, endColumn: 0 }],
              rule: { uid: 'dv-1', type: 'whole' },
            },
          ],
        },
      ],
      noteStates: [
        {
          sheetId: 'sheet-1',
          notes: [{ row: 1, column: 0, author: 'Alice', text: 'restart-safe' }],
        },
      ],
      definedNamesState: {
        names: [{ name: 'LiveName', formula: 'Sheet1!$A$1' }],
        preserveNames: ['LegacyName'],
      },
    }

    univerSync.applyRendererRestartReplay(runtime, state, replay)

    expect(setCriteria).toHaveBeenCalledWith(1, {
      colId: 1,
      filters: { filters: ['kept'], blank: true },
      customFilters: {
        customFilters: [{ val: '10', operator: 'greaterThan' }],
      },
    })
    expect(addCf).toHaveBeenCalledWith(expect.objectContaining({ cfId: 'restart-cf-sheet-1-0' }))
    expect(syncExecuteCommand).toHaveBeenCalledWith(
      'data-validation.mutation.addRule',
      expect.objectContaining({ subUnitId: 'sheet-1' }),
    )
    expect(createNote).toHaveBeenCalledOnce()
    expect(insertName).toHaveBeenCalledOnce()
    expect(setValue).toHaveBeenCalledOnce()
    expect(state.sheetProtections.get('sheet-1')).toEqual({
      protected: true,
      hasPassword: false,
    })
    expect(state.uninstalledDefinedNames).toEqual(new Set(['LegacyName']))
    expect(addTable).toHaveBeenCalled()
  })

  it('reapplies hyperlink journal style and captured filter visibility after lazy base patches', () => {
    const journal = createEditJournal()
    journal.filterDirty.add('sheet-1')
    journal.hyperlinks.set(
      'sheet-1',
      new Map([
        ['1:0', 'https://edited.example'],
        ['2:0', null],
      ]),
    )
    const state = createRestartLazyState(
      workbookFile('22222222-2222-4222-8222-222222222222', 'b'),
      journal,
      2,
    )
    const filterState = {
      sheetId: 'sheet-1',
      filter: null,
      hiddenRows: [2, 3, 5],
      visibilityRange: { startRow: 1, startColumn: 0, endRow: 6, endColumn: 1 },
    }
    state.restartFilterStates.set('sheet-1', structuredClone(filterState))
    const setValue = vi.fn()
    const showRows = vi.fn()
    const hideRows = vi.fn()
    const worksheet = {
      getSheetId: () => 'sheet-1',
      getRange: () => ({ setValue }),
      getFilter: () => null,
      showRows,
      hideRows,
    }

    expect(
      univerSync.collectFilterStates(
        { univerAPI: { getActiveWorkbook: () => ({}) } } as unknown as UniverRuntime,
        state,
      ),
    ).toEqual([filterState])
    univerSync.applyJournalHyperlinks(worksheet as never, journal, {
      startRow: 0,
      startColumn: 0,
      endRow: 3,
      endColumn: 1,
    })
    univerSync.finalizeRestartFilter(worksheet as never, state, 'sheet-1')

    expect(setValue).toHaveBeenCalledTimes(2)
    expect(showRows).toHaveBeenCalledWith(1, 6)
    expect(hideRows).toHaveBeenNthCalledWith(1, 2, 2)
    expect(hideRows).toHaveBeenNthCalledWith(2, 5, 1)
    expect(state.restartFilterStates.get('sheet-1')).toEqual(filterState)
    expect(state.finalizedRestartFilterSheets).toEqual(new Set(['sheet-1']))
  })

  it('keeps the complete declarative journal authoritative and rolls back any live replay failure', async () => {
    const journal = createEditJournal()
    journal.cells.set('sheet-1', new Map())
    journal.structuralOps.set('sheet-1', [{ kind: 'insert-rows', index: 1, count: 1 }])
    journal.chartEdits.set('/xl/charts/chart1.xml', { title: 'Changed' })
    journal.visualAdds.push({ id: 'added-visual' } as never)
    journal.visualEdits.set('visual-1', { remove: true } as never)
    journal.tableAdds.push({ sheetId: 'sheet-1', name: 'Table1' } as never)
    journal.pivotAdds.push({ sheetId: 'sheet-1', name: 'Pivot1' } as never)
    journal.sparklineAdds.push({ sheetId: 'sheet-1', type: 'line', cells: [] } as never)
    journal.filterDirty.add('sheet-1')
    journal.cfDirty.add('sheet-1')
    journal.dvDirty.add('sheet-1')
    journal.noteDirty.add('sheet-1')
    journal.definedNames.dirty = true
    journal.sheetProtection.set('sheet-1', true)
    journal.hyperlinks.set('sheet-1', new Map([['0:0', 'https://example.com']]))
    journal.pageSetup.set('sheet-1', { orientation: 'landscape', showFormulas: true })
    journal.pivotCacheRefresh.add('/xl/pivotCache/pivotCacheDefinition1.xml')
    journal.pivotRefreshUpdates.set('/xl/pivotCache/pivotCacheDefinition1.xml', {
      sheetId: 'sheet-1',
      newOutputRef: 'A1:C8',
    })
    journal.sheets.orderDirty = true
    const oldFile = workbookFile('11111111-1111-4111-8111-111111111111', 'a')
    const freshFile = workbookFile('22222222-2222-4222-8222-222222222222', 'b')
    const oldState = createRestartLazyState(oldFile, journal, 1)
    const stateRef = { current: oldState }
    let visible = { id: oldFile.sessionId }
    const result = await restartAppWorkbookSession({
      stateRef,
      payload: { previousSessionId: oldFile.sessionId, file: freshFile },
      seen: new Set(),
      captureVisibleWorkbook: () => ({ ...visible }),
      createFreshWorkbookSnapshot: () => ({ id: freshFile.sessionId }),
      installVisibleWorkbook: (snapshot) => {
        visible = { ...snapshot }
      },
      afterFreshInstall: () => {
        throw new Error('dirty live-model replay rejected')
      },
      setEditable: vi.fn(),
      setWorkbookFile: vi.fn(),
      setPendingEdits: vi.fn(),
      setRevision: vi.fn(),
    })

    expect(result.status).toBe('failed')
    expect(stateRef.current).not.toBeNull()
    expect(stateRef.current!.editJournal).toBe(journal)
    expect(visible.id).toBe(oldFile.sessionId)
    expect(journal.chartEdits.has('/xl/charts/chart1.xml')).toBe(true)
    expect(journal.visualAdds).toHaveLength(1)
    expect(journal.visualEdits.size).toBe(1)
    expect(journal.tableAdds).toHaveLength(1)
    expect(journal.pivotAdds).toHaveLength(1)
    expect(journal.sparklineAdds).toHaveLength(1)
    expect(journal.sheetProtection.get('sheet-1')).toBe(true)
    expect(journal.pageSetup.get('sheet-1')?.orientation).toBe('landscape')
    expect(journal.hyperlinks.get('sheet-1')?.get('0:0')).toBe('https://example.com')
    expect(journal.pivotCacheRefresh.size).toBe(1)
    expect(journal.pivotRefreshUpdates.size).toBe(1)
  })
})

function workbookFile(sessionId: string, sha: string): WorkbookFile {
  return {
    sessionId,
    name: 'book.xlsx',
    path: 'book.xlsx',
    sha256: sha.repeat(64),
    entryCount: 1,
    sheets: [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        rowCount: 2,
        columnCount: 1,
        columnWidths: [{ startColumn: 0, endColumn: 0, hidden: false, width: 10, outlineLevel: 1 }],
        defaultRowHeight: null,
        defaultColumnWidth: null,
        freeze: null,
        hidden: false,
        tabColor: null,
        showGridLines: true,
        showFormulas: true,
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
