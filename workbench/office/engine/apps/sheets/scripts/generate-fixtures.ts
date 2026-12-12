import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import {
  buildV1CompatibilityFixture,
  buildEditFixture,
  buildStructureFixture,
  buildSheetsFixture,
  buildKitchenSinkFixture,
} from '../tests/fixture-builder'

const FIXTURES: ReadonlyArray<[string, () => Promise<Buffer>]> = [
  ['compatibility-basic.xlsx', buildV1CompatibilityFixture],
  ['compatibility-edit.xlsx', buildEditFixture],
  ['compatibility-structure.xlsx', buildStructureFixture],
  ['compatibility-sheets.xlsx', buildSheetsFixture],
  ['compatibility-kitchen-sink.xlsx', buildKitchenSinkFixture],
]

// Hand-authored oracle for the v1 gate. It is intentionally not derived from
// the OOXML bytes or sidecar output: tests pin this object independently, so a
// fixture and parser cannot accidentally agree on the same regression.
const COMPATIBILITY_BASIC_EXPECTED = {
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

async function main(): Promise<void> {
  const outputDirectory = resolve('fixtures/generated')
  await mkdir(outputDirectory, { recursive: true })
  for (const [name, build] of FIXTURES) {
    await writeFile(resolve(outputDirectory, name), await build())
    process.stdout.write(`Generated fixtures/generated/${name}\n`)
  }
  await writeFile(
    resolve(outputDirectory, 'compatibility-basic.expected.json'),
    `${JSON.stringify(COMPATIBILITY_BASIC_EXPECTED, null, 2)}\n`,
  )
  process.stdout.write('Generated fixtures/generated/compatibility-basic.expected.json\n')
}

void main()
