import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { saveWorkbookViaSidecar, type ArchiveEntry } from '../src/gateway/xlsx-package-io'
import { sidecarOpenResultSchema } from '../src/main/workbook-session-open'
import { XlsxSidecarClient } from '../src/main/xlsx-sidecar-client'
import { workbookRangeResultSchema } from '../src/shared/desktop-api'

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/generated/', import.meta.url))
const SOURCE_PATH = join(FIXTURE_DIR, 'compatibility-basic.xlsx')
const EXPECTED_PATH = join(FIXTURE_DIR, 'compatibility-basic.expected.json')
const SAVED_PATH = join(FIXTURE_DIR, '.compatibility-basic.saved.xlsx')
const SHEETS_ROOT = fileURLToPath(new URL('../', import.meta.url))
const TSX_CLI = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
const execFileAsync = promisify(execFile)

const CONTRACT = {
  version: 1,
  workbook: 'compatibility-basic.xlsx',
  sheet: { id: 'sheet-1', name: 'Sheet1' },
  cells: {
    A1: { value: 'Old', styleIndex: 1 },
    B1: { value: 10 },
    C1: { value: 20 },
    D1: { value: 30, formula: '=SUM(B1:C1)' },
  },
  merge: { startRow: 1, startColumn: 0, endRow: 1, endColumn: 1 },
  style: {
    index: 1,
    bold: true,
    fontFamily: 'Calibri',
    fontSize: 12,
    fontColor: '#FFFFFF',
    fillColor: '#4472C4',
    horizontalAlignment: 'center',
    verticalAlignment: 'center',
    wrapText: true,
    borderBottom: { style: 'thin', color: '#203864' },
  },
  chart: {
    kind: 'chart',
    title: 'Baseline values',
    chartTypes: ['barChart'],
    anchor: { fromRow: 3, fromColumn: 0, toRow: 14, toColumn: 6 },
    series: [{ name: 'Values', categories: ['First', 'Second'], values: [10, 20] }],
  },
  untouchedSibling: { address: 'B1', value: 10 },
} as const

describe('XLSX v1 compatibility baseline', () => {
  const client = new XlsxSidecarClient(sidecarBinaryPath())
  let sourceSession: string | null = null
  let savedSession: string | null = null

  beforeAll(async () => {
    await rm(SAVED_PATH, { force: true })
  })

  afterAll(async () => {
    if (savedSession) await client.close(savedSession)
    if (sourceSession) await client.close(sourceSession)
    client.stop()
    await rm(SAVED_PATH, { force: true })
  })

  it('opens scalar, cached formula, format, merge, and chart metadata through the sidecar', async () => {
    const expected = JSON.parse(await readFile(EXPECTED_PATH, 'utf8')) as unknown
    expect(expected).toEqual(CONTRACT)

    const opened = sidecarOpenResultSchema.parse(await client.open(SOURCE_PATH))
    sourceSession = opened.sessionId
    expect(opened.sheets[0]).toMatchObject(CONTRACT.sheet)
    expect(opened.styles[CONTRACT.style.index]).toMatchObject({
      bold: CONTRACT.style.bold,
      fontFamily: CONTRACT.style.fontFamily,
      fontSize: CONTRACT.style.fontSize,
      fontColor: CONTRACT.style.fontColor,
      fillColor: CONTRACT.style.fillColor,
      horizontalAlignment: CONTRACT.style.horizontalAlignment,
      verticalAlignment: CONTRACT.style.verticalAlignment,
      wrapText: CONTRACT.style.wrapText,
      borderBottom: CONTRACT.style.borderBottom,
    })
    expect(opened.visuals).toContainEqual(
      expect.objectContaining({
        kind: CONTRACT.chart.kind,
        anchor: expect.objectContaining(CONTRACT.chart.anchor),
        chart: expect.objectContaining({
          title: CONTRACT.chart.title,
          chartTypes: CONTRACT.chart.chartTypes,
          series: expect.arrayContaining([expect.objectContaining(CONTRACT.chart.series[0])]),
        }),
      }),
    )

    const range = workbookRangeResultSchema.parse(
      await client.readRange({
        sessionId: opened.sessionId,
        sheetId: CONTRACT.sheet.id,
        range: { startRow: 0, endRow: 1, startColumn: 0, endColumn: 3 },
      }),
    )
    expect(range.cells).toEqual(
      expect.arrayContaining([
        { row: 0, column: 0, ...CONTRACT.cells.A1 },
        { row: 0, column: 1, ...CONTRACT.cells.B1 },
        { row: 0, column: 2, ...CONTRACT.cells.C1 },
        { row: 0, column: 3, ...CONTRACT.cells.D1 },
      ]),
    )
    expect(range.merges).toContainEqual(CONTRACT.merge)
  })

  it('edits value and style, preserves sibling CRCs, and reopens its own output', async () => {
    const before = manifestByName(await client.archiveManifest(SOURCE_PATH))
    await saveWorkbookViaSidecar({
      client,
      sourcePath: SOURCE_PATH,
      targetPath: SAVED_PATH,
      edits: [
        {
          sheetName: CONTRACT.sheet.name,
          row: 0,
          column: 0,
          writeValue: true,
          cell: { value: 'Verified' },
          style: { italic: true },
        },
      ],
    })
    const after = manifestByName(await client.archiveManifest(SAVED_PATH))
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort())

    const changed = [...before].flatMap(([name, entry]) =>
      sameArchiveEntry(entry, after.get(name)) ? [] : [name],
    )
    expect(changed.sort()).toEqual(['xl/styles.xml', 'xl/worksheets/sheet1.xml'])
    expect(after.get('xl/charts/chart1.xml')).toEqual(before.get('xl/charts/chart1.xml'))
    expect(after.get('customXml/item1.xml')).toEqual(before.get('customXml/item1.xml'))

    const reopened = sidecarOpenResultSchema.parse(await client.open(SAVED_PATH))
    savedSession = reopened.sessionId
    const range = workbookRangeResultSchema.parse(
      await client.readRange({
        sessionId: reopened.sessionId,
        sheetId: CONTRACT.sheet.id,
        range: { startRow: 0, endRow: 1, startColumn: 0, endColumn: 3 },
      }),
    )
    expect(range.cells).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 0, column: 0, value: 'Verified' }),
        expect.objectContaining({ row: 0, column: 1, value: CONTRACT.untouchedSibling.value }),
        { row: 0, column: 3, ...CONTRACT.cells.D1 },
      ]),
    )
    expect(range.merges).toContainEqual(CONTRACT.merge)
    const edited = range.cells.find((cell) => cell.row === 0 && cell.column === 0)
    expect(edited?.styleIndex).toBeTypeOf('number')
    expect(reopened.styles[edited?.styleIndex ?? -1]).toMatchObject({
      italic: true,
      bold: CONTRACT.style.bold,
      fontFamily: CONTRACT.style.fontFamily,
      fontSize: CONTRACT.style.fontSize,
      fontColor: CONTRACT.style.fontColor,
      fillColor: CONTRACT.style.fillColor,
      horizontalAlignment: CONTRACT.style.horizontalAlignment,
      verticalAlignment: CONTRACT.style.verticalAlignment,
      wrapText: CONTRACT.style.wrapText,
      borderBottom: CONTRACT.style.borderBottom,
    })
    expect(reopened.visuals).toContainEqual(
      expect.objectContaining({
        kind: CONTRACT.chart.kind,
        anchor: expect.objectContaining(CONTRACT.chart.anchor),
        chart: expect.objectContaining({
          title: CONTRACT.chart.title,
          chartTypes: CONTRACT.chart.chartTypes,
          series: expect.arrayContaining([expect.objectContaining(CONTRACT.chart.series[0])]),
        }),
      }),
    )
  })

  it('publishes the explicit v1 feature gate in the compatibility report', async () => {
    await execFileAsync(process.execPath, [TSX_CLI, 'scripts/verify-compatibility.ts'], {
      cwd: SHEETS_ROOT,
    })
    const report = JSON.parse(
      await readFile(join(SHEETS_ROOT, 'reports/compatibility.json'), 'utf8'),
    ) as {
      passed: boolean
      v1Baseline?: { passed: boolean; features: string[]; metadataFile: string }
    }
    expect(report.v1Baseline).toEqual({
      passed: true,
      metadataFile: 'compatibility-basic.expected.json',
      features: [
        'scalar',
        'cached-formula',
        'font',
        'fill',
        'border',
        'alignment',
        'merge',
        'chart',
      ],
    })
    expect(report.passed).toBe(true)
  }, 20_000)
})

function manifestByName(value: unknown): Map<string, ArchiveEntry> {
  const entries = (value as { entries: ArchiveEntry[] }).entries
  return new Map(entries.map((entry) => [entry.name, entry]))
}

function sameArchiveEntry(left: ArchiveEntry, right: ArchiveEntry | undefined): boolean {
  return (
    right !== undefined &&
    left.crc32 === right.crc32 &&
    left.uncompressedSize === right.uncompressedSize
  )
}

function sidecarBinaryPath(): string {
  const executable = process.platform === 'win32' ? 'xlsx-sidecar.exe' : 'xlsx-sidecar'
  return fileURLToPath(new URL(`../../../../../target/release/${executable}`, import.meta.url))
}
