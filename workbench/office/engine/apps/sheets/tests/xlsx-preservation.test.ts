import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'

import {
  applyPlanToXlsx,
  inventoryXlsx,
  readBasicWorkbook,
} from '../src/gateway/xlsx-gateway'
import type { ChangePlan } from '../src/domain/workbook.types'
import { buildCompatibilityFixture } from './fixture-builder'

describe('XLSX preservation gateway', () => {
  it('imports worksheet values for the desktop editor', async () => {
    const imported = await readBasicWorkbook(await buildCompatibilityFixture())

    expect(imported.snapshot.sheets).toEqual([{
      id: 'sheet-1',
      name: 'Sheet1',
      cells: {
        A1: { value: 'Old' },
        B1: { value: 10 },
      },
    }])
    expect(imported.sheetNamesById).toEqual({ 'sheet-1': 'Sheet1' })
  })

  it('imports hidden worksheet and valid structural dimensions only', async () => {
    const imported = await readBasicWorkbook(await buildStructuralMetadataFixture())

    expect(imported.snapshot.sheets).toEqual([{
      id: 'sheet-1',
      name: 'Sheet1',
      hidden: true,
      cells: {
        A1: { value: 'Old' },
        B1: { value: 10 },
      },
      rowHeights: { '2': 24 },
      hiddenRows: { '2': true },
      colWidths: { B: 18, C: 18 },
      hiddenColumns: { B: true, C: true },
    }])
  })

  it('imports a very hidden worksheet as hidden', async () => {
    const imported = await readBasicWorkbook(await buildStructuralMetadataFixture('veryHidden'))

    expect(imported.snapshot.sheets[0]).toMatchObject({ hidden: true })
  })

  it('changes only the target worksheet entry', async () => {
    const source = await buildCompatibilityFixture()
    const mutation = await applyPlanToXlsx(source, createPlan(), { 'sheet-1': 'Sheet1' })
    const before = new Map(mutation.beforeEntries.map((entry) => [entry.path, entry.sha256]))
    const after = new Map(mutation.afterEntries.map((entry) => [entry.path, entry.sha256]))

    expect(mutation.touchedEntries).toEqual(['xl/worksheets/sheet1.xml'])
    expect(after.get('xl/worksheets/sheet1.xml')).not.toBe(before.get('xl/worksheets/sheet1.xml'))
    for (const [path, hash] of before) {
      if (path !== 'xl/worksheets/sheet1.xml') expect(after.get(path)).toBe(hash)
    }
  })

  it('writes a formula while preserving unknown and chart parts', async () => {
    const source = await buildCompatibilityFixture()
    const formulaPlan: ChangePlan = {
      ...createPlan(),
      transactionId: 'formula-1',
      cellChanges: [{
        sheetId: 'sheet-1',
        address: 'B2',
        before: { value: null },
        after: { value: null, formula: '=SUM(B1:B1)' },
      }],
    }
    const mutation = await applyPlanToXlsx(source, formulaPlan, { 'sheet-1': 'Sheet1' })
    const entries = await inventoryXlsx(mutation.buffer)
    const paths = entries.map((entry) => entry.path)

    expect(paths).toContain('customXml/item1.xml')
    expect(paths).toContain('xl/charts/chart1.xml')
  })

  it('fails closed when a sheet mapping is absent', async () => {
    const source = await buildCompatibilityFixture()
    await expect(applyPlanToXlsx(source, createPlan(), {})).rejects.toThrow(
      'Missing XLSX sheet mapping',
    )
  })

  it('rejects a write when the package content differs from the preview', async () => {
    const source = await buildCompatibilityFixture()
    const stalePlan: ChangePlan = {
      ...createPlan(),
      cellChanges: [{
        sheetId: 'sheet-1',
        address: 'A1',
        before: { value: 'Unexpected' },
        after: { value: 'New' },
      }],
    }
    await expect(applyPlanToXlsx(source, stalePlan, { 'sheet-1': 'Sheet1' })).rejects.toThrow(
      'no longer has the expected content',
    )
  })
})

function createPlan(): ChangePlan {
  return {
    transactionId: 'tx-1',
    baseRevision: 0,
    cellChanges: [{
      sheetId: 'sheet-1',
      address: 'A1',
      before: { value: 'Old' },
      after: { value: 'New' },
    }],
    sheetRenames: [],
    structuralChanges: [],
    formatChanges: [],
    warnings: [],
  }
}

async function buildStructuralMetadataFixture(sheetState = 'hidden'): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await buildCompatibilityFixture())
  zip.file(
    'xl/workbook.xml',
    '<?xml version="1.0" encoding="UTF-8"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      `<sheets><sheet r:id="rId1" state="${sheetState}" sheetId="1" name="Sheet1"/></sheets>` +
      '</workbook>',
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<?xml version="1.0" encoding="UTF-8"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<cols>' +
      '<col hidden="1" customWidth="1" width="18" max="3" min="2"/>' +
      '<col min="4" max="3" width="9" customWidth="1"/>' +
      '<col min="0" max="1" width="9" customWidth="1"/>' +
      '<col min="16384" max="16385" width="9" customWidth="1"/>' +
      '<col min="5" max="5" width="0" customWidth="1"/>' +
      '<col min="6" max="6" width="Infinity" customWidth="1"/>' +
      '</cols>' +
      '<sheetData>' +
      '<row hidden="1" customHeight="1" ht="24" r="2"/>' +
      '<row r="0" ht="11" customHeight="1" hidden="1"/>' +
      '<row r="1048577" ht="11" customHeight="1" hidden="1"/>' +
      '<row r="3" ht="0" customHeight="1"/>' +
      '<row r="4" ht="Infinity" customHeight="1"/>' +
      '<row r="5" ht="11" customHeight="0"/>' +
      '<row r="6" hidden="0"/>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>Old</t></is></c><c r="B1"><v>10</v></c></row>' +
      '</sheetData>' +
      '</worksheet>',
  )
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}
