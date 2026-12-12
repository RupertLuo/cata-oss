import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { applyPlanToXlsx } from '../src/gateway/xlsx-gateway'
import { sidecarOpenResultSchema } from '../src/main/workbook-session-open'
import { XlsxSidecarClient } from '../src/main/xlsx-sidecar-client'
import { workbookRangeResultSchema } from '../src/shared/desktop-api'
import type { CellState, ChangePlan } from '../src/domain/workbook.types'

interface CorpusCase {
  fixture: string
  sheetName: string
  address: string
  before: CellState
  after: CellState
}

/// One surgical cell edit per fixture; every other package entry must
/// survive byte-identical, including binary and exotic parts.
const CORPUS: readonly CorpusCase[] = [
  {
    fixture: 'compatibility-basic.xlsx',
    sheetName: 'Sheet1',
    address: 'A1',
    before: { value: 'Old' },
    after: { value: 'Verified' },
  },
  {
    fixture: 'compatibility-edit.xlsx',
    sheetName: 'Data',
    address: 'C1',
    before: { value: 5 },
    after: { value: 6 },
  },
  {
    fixture: 'compatibility-structure.xlsx',
    sheetName: 'Data',
    address: 'A1',
    before: { value: 1 },
    after: { value: 99 },
  },
  {
    fixture: 'compatibility-sheets.xlsx',
    sheetName: 'Data',
    address: 'A1',
    before: { value: 1 },
    after: { value: 99 },
  },
  {
    fixture: 'compatibility-kitchen-sink.xlsx',
    sheetName: 'Data',
    address: 'A1',
    before: { value: 1 },
    after: { value: 99 },
  },
]

interface FixtureReport {
  fixture: string
  passed: boolean
  error?: string
  touchedEntries: string[]
  changedEntries: string[]
  removedEntries: string[]
  unexpectedChanges: string[]
  preservedEntryCount: number
}

const V1_FEATURES = [
  'scalar',
  'cached-formula',
  'font',
  'fill',
  'border',
  'alignment',
  'merge',
  'chart',
] as const

interface V1Expected {
  sheet: { id: string; name: string }
  cells: {
    A1: { value: string; styleIndex: number }
    D1: { value: number; formula: string }
  }
  merge: { startRow: number; startColumn: number; endRow: number; endColumn: number }
  style: {
    index: number
    bold: boolean
    fontFamily: string
    fontSize: number
    fontColor: string
    fillColor: string
    horizontalAlignment: string
    verticalAlignment: string
    wrapText: boolean
    borderBottom: { style: string; color: string }
  }
  chart: {
    kind: 'chart'
    title: string
    chartTypes: string[]
    anchor: { fromRow: number; fromColumn: number; toRow: number; toColumn: number }
    series: { name: string; categories: string[]; values: number[] }[]
  }
}

interface V1BaselineReport {
  passed: boolean
  metadataFile: string
  features: string[]
  failedFeatures?: string[]
  error?: string
}

async function verifyCase(entry: CorpusCase): Promise<FixtureReport> {
  const source = await readFile(resolve('fixtures/generated', entry.fixture))
  const plan: ChangePlan = {
    transactionId: `compatibility-check-${entry.fixture}`,
    baseRevision: 0,
    cellChanges: [
      {
        sheetId: 'sheet-under-test',
        address: entry.address,
        before: entry.before,
        after: entry.after,
      },
    ],
    sheetRenames: [],
    structuralChanges: [],
    formatChanges: [],
    warnings: [],
  }
  try {
    const mutation = await applyPlanToXlsx(source, plan, {
      'sheet-under-test': entry.sheetName,
    })
    const beforeByPath = new Map(mutation.beforeEntries.map((e) => [e.path, e.sha256]))
    const afterPaths = new Set(mutation.afterEntries.map((e) => e.path))
    const changedEntries = mutation.afterEntries
      .filter((e) => beforeByPath.get(e.path) !== e.sha256)
      .map((e) => e.path)
    // entries that vanished from the package are preservation failures too —
    // hash comparison alone never sees them because they have no after-entry
    const removedEntries = mutation.beforeEntries
      .filter((e) => !afterPaths.has(e.path))
      .map((e) => e.path)
    const unexpectedChanges = [...changedEntries, ...removedEntries].filter(
      (path) => !mutation.touchedEntries.includes(path),
    )
    return {
      fixture: entry.fixture,
      passed: unexpectedChanges.length === 0 && changedEntries.length > 0,
      touchedEntries: [...mutation.touchedEntries],
      changedEntries,
      removedEntries,
      unexpectedChanges,
      preservedEntryCount: mutation.afterEntries.length - changedEntries.length,
    }
  } catch (error) {
    return {
      fixture: entry.fixture,
      passed: false,
      error: error instanceof Error ? error.message : String(error),
      touchedEntries: [],
      changedEntries: [],
      removedEntries: [],
      unexpectedChanges: [],
      preservedEntryCount: 0,
    }
  }
}

async function verifyV1Baseline(): Promise<V1BaselineReport> {
  const metadataFile = 'compatibility-basic.expected.json'
  const path = resolve('fixtures/generated/compatibility-basic.xlsx')
  const expected = JSON.parse(
    await readFile(resolve('fixtures/generated', metadataFile), 'utf8'),
  ) as V1Expected
  const client = new XlsxSidecarClient(sidecarBinaryPath())
  let sessionId: string | null = null
  try {
    const opened = sidecarOpenResultSchema.parse(await client.open(path))
    sessionId = opened.sessionId
    const range = workbookRangeResultSchema.parse(
      await client.readRange({
        sessionId,
        sheetId: expected.sheet.id,
        range: { startRow: 0, endRow: 1, startColumn: 0, endColumn: 3 },
      }),
    )
    const a1 = range.cells.find((cell) => cell.row === 0 && cell.column === 0)
    const d1 = range.cells.find((cell) => cell.row === 0 && cell.column === 3)
    const style = opened.styles[expected.style.index]
    const chart = opened.visuals.find((visual) => visual.kind === 'chart')
    const expectedSeries = expected.chart.series[0]
    const checks: Record<(typeof V1_FEATURES)[number], boolean> = {
      scalar:
        a1?.value === expected.cells.A1.value && a1.styleIndex === expected.cells.A1.styleIndex,
      'cached-formula':
        d1?.value === expected.cells.D1.value && d1.formula === expected.cells.D1.formula,
      font:
        style?.bold === expected.style.bold &&
        style.fontFamily === expected.style.fontFamily &&
        style.fontSize === expected.style.fontSize &&
        style.fontColor === expected.style.fontColor,
      fill: style?.fillColor === expected.style.fillColor,
      border: same(style?.borderBottom, expected.style.borderBottom),
      alignment:
        style?.horizontalAlignment === expected.style.horizontalAlignment &&
        style.verticalAlignment === expected.style.verticalAlignment &&
        style.wrapText === expected.style.wrapText,
      merge: range.merges.some((merge) => same(merge, expected.merge)),
      chart:
        chart?.kind === expected.chart.kind &&
        chart.chart?.title === expected.chart.title &&
        same(chart.chart?.chartTypes, expected.chart.chartTypes) &&
        expectedSeries !== undefined &&
        chart.chart?.series.some(
          (series) =>
            series.name === expectedSeries.name &&
            same(series.categories, expectedSeries.categories) &&
            same(series.values, expectedSeries.values),
        ) === true &&
        Object.entries(expected.chart.anchor).every(
          ([key, value]) => chart.anchor[key as keyof typeof expected.chart.anchor] === value,
        ),
    }
    const features = V1_FEATURES.filter((feature) => checks[feature])
    const failedFeatures = V1_FEATURES.filter((feature) => !checks[feature])
    return {
      passed: failedFeatures.length === 0,
      metadataFile,
      features,
      ...(failedFeatures.length === 0 ? {} : { failedFeatures }),
    }
  } catch (error) {
    return {
      passed: false,
      metadataFile,
      features: [],
      failedFeatures: [...V1_FEATURES],
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    try {
      if (sessionId) await client.close(sessionId)
    } finally {
      client.stop()
    }
  }
}

async function main(): Promise<void> {
  const fixtures: FixtureReport[] = []
  for (const entry of CORPUS) fixtures.push(await verifyCase(entry))
  const v1Baseline = await verifyV1Baseline()
  const report = {
    passed: fixtures.every((f) => f.passed) && v1Baseline.passed,
    fixtureCount: fixtures.length,
    v1Baseline,
    fixtures,
  }

  await mkdir(resolve('reports'), { recursive: true })
  await writeFile(resolve('reports/compatibility.json'), `${JSON.stringify(report, null, 2)}\n`)
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  if (!report.passed) process.exitCode = 1
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function sidecarBinaryPath(): string {
  const executable = process.platform === 'win32' ? 'xlsx-sidecar.exe' : 'xlsx-sidecar'
  return fileURLToPath(new URL(`../../../../../target/release/${executable}`, import.meta.url))
}

void main()
