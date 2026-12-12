import { execFile } from 'node:child_process'
import { access, chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import JSZip from 'jszip'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error Build-owner JavaScript has no TypeScript declaration.
import { bundleXlsxFileRunner } from '../../../../../scripts/build-cata-office-editors.mjs'
import { readBasicWorkbook, sha256 } from '../src/gateway/xlsx-gateway'
import { recalculateFile } from '../src/file-tools/xlsx-runner'
import { buildEditFixture, buildV1CompatibilityFixture } from './fixture-builder'

const execute = promisify(execFile)
const root = resolve(import.meta.dirname, '../../../../..')
const sidecar = process.env.CATALYST_TEST_XLSX_SIDECAR ?? join(root, 'target/debug', process.platform === 'win32' ? 'xlsx-sidecar.exe' : 'xlsx-sidecar')
let temporary: string
let runner: string

beforeAll(async () => {
  await access(sidecar) // This suite requires a built native engine; never silently use a fake evaluator.
  temporary = await mkdtemp(join(process.cwd(), '.xlsx-file-runner-'))
  runner = join(temporary, 'xlsx-runner.cjs')
  await writeFile(runner, await bundleXlsxFileRunner({ workbenchRoot: root }))
})
afterAll(async () => { if (temporary) await rm(temporary, { recursive: true, force: true }) })

async function fixture(extraFormula?: string) {
  const zip = await JSZip.loadAsync(await buildEditFixture())
  const formulas = ['100/(1+A1)', 'A2*(1+A3)', 'A2*A4', 'IF(A5>0,A5*2,0)', 'IF(A2>0,"OK","FAIL")', 'TRUE()', '"TRUE"', '"#N/A"', '""']
  if (extraFormula) formulas.push(extraFormula)
  const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const inputs = [0.1, 100, 0.1, 0.2, 25]
  zip.file('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + formulas.map((formula, i) => `<row r="${i+1}">${i < inputs.length ? `<c r="A${i+1}"><v>${inputs[i]}</v></c>` : ''}<c r="B${i+1}"><f>${escape(formula)}</f><v>999</v></c></row>`).join('') + '</sheetData></worksheet>')
  zip.file('xl/styles.xml', '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>')
  for (const [name, entry] of Object.entries(zip.files)) if (!entry.dir && (name.endsWith('.xml') || name.endsWith('.rels'))) zip.file(name, (await entry.async('string')).replace(/>\s+</g, '><'))
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

async function invoke(args: string[], binary = sidecar) {
  try {
    const result = await execute(process.execPath, [runner, ...args], { cwd: temporary, env: { ...process.env, CATALYST_XLSX_SIDECAR_PATH: binary }, timeout: 65_000, maxBuffer: 8 * 1024 * 1024 })
    return { code: 0, result: JSON.parse(result.stdout) }
  } catch (error) {
    const result = error as { code: number; stdout: string }
    return { code: result.code, result: JSON.parse(result.stdout) }
  }
}

describe('production XLSX file runner', () => {
  it.each(['relative', 'package-root'] as const)('recalculates a workbook with %s chart relationships while preserving the native chart package', async (targetKind) => {
    const zip = await JSZip.loadAsync(await buildV1CompatibilityFixture())
    const worksheet = 'xl/worksheets/sheet1.xml'
    zip.file(worksheet, (await zip.file(worksheet)!.async('string')).replace('<v>30</v>', '<v>999</v>'))
    zip.file('xl/styles.xml', (await zip.file('xl/styles.xml')!.async('string')).replace('</styleSheet>', '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'))
    for (const [path, entry] of Object.entries(zip.files)) {
      if (entry.dir || !(path.endsWith('.xml') || path.endsWith('.rels'))) continue
      let xml = (await entry.async('string')).replace(/>\s+</g, '><')
      if (targetKind === 'package-root' && path.endsWith('.rels')) xml = xml.replaceAll('Target="../', 'Target="/xl/')
      zip.file(path, xml)
    }
    const source = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    const input = `charts-${targetKind}.xlsx`, output = `charts-${targetKind}-out.xlsx`
    await writeFile(join(temporary, input), source)
    const { code, result } = await invoke(['recalculate', '--input', input, '--input-sha256', sha256(source), '--output', output])
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, formulaCount: 1, evaluatedCount: 1 })
    expect(code).toBe(0)
    expect(await readFile(join(temporary, input))).toEqual(source)
    const bytes = await readFile(join(temporary, output))
    const imported = await readBasicWorkbook(bytes)
    expect(imported.snapshot.sheets[0]?.cells.D1?.formulaCachedValue).toBe(30)
    expect(imported.snapshot.sheets[0]?.visuals).toHaveLength(1)
    const saved = await JSZip.loadAsync(bytes)
    // Only the scalar cache changes; chart XML, drawing XML, relationships and
    // every other original part remain byte-for-byte native OOXML.
    for (const [path, entry] of Object.entries(zip.files)) {
      if (entry.dir || path === worksheet) continue
      expect(await saved.file(path)!.async('nodebuffer'), path).toEqual(await entry.async('nodebuffer'))
    }
  })

  it.each(['shared', 'array', 'spill-metadata', 'spill-reference', 'prefixed-worksheet', 'prefixed-workbook'] as const)('rejects unsupported %s formula coverage without publishing stale caches', async (shape) => {
    const zip = await JSZip.loadAsync(await fixture())
    const part = shape === 'prefixed-workbook' ? 'xl/workbook.xml' : 'xl/worksheets/sheet1.xml'
    let xml = await zip.file(part)!.async('string')
    if (shape === 'shared') {
      xml = xml.replace(/<f>[^<]*<\/f>/, '<f t="shared" si="0" ref="B1:B2">A1*2</f>')
        .replace('<f>A2*(1+A3)</f>', '<f t="shared" si="0"/>')
    } else if (shape === 'array') {
      xml = xml.replace(/<f>[^<]*<\/f>/, '<f t="array" ref="B1:B2">A1:A2*2</f>')
    } else if (shape === 'spill-metadata') {
      xml = xml.replace('<c r="B1">', '<c r="B1" cm="1">')
    } else if (shape === 'spill-reference') {
      xml = xml.replace(/<f>[^<]*<\/f>/, '<f>SUM(A1#)</f>')
    } else {
      xml = xml.replace(/<(\/?)([A-Za-z_]\w*)(?=[\s/>])/g, '<$1x:$2')
        .replace('xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"', 'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"')
    }
    zip.file(part, xml)
    const source = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    // Confirm the real failure mode: the old reader misses a shared follower
    // or every formula in a legal namespace-prefixed worksheet. A prefixed
    // workbook already errors, but should also have a clear unsupported result.
    if (shape === 'prefixed-workbook') {
      await expect(readBasicWorkbook(source)).rejects.toThrow('no readable worksheets')
    } else if (shape === 'shared' || shape === 'prefixed-worksheet') {
      const before = await readBasicWorkbook(source)
      const formulaCount = before.snapshot.sheets.flatMap((sheet) => Object.values(sheet.cells)).filter((cell) => cell.formula).length
      expect(formulaCount).toBe(shape === 'shared' ? 8 : 0)
      if (shape === 'shared') expect(before.snapshot.sheets[0]!.cells.B2).toEqual({ value: 999 })
    }
    const input = `shape-${shape}.xlsx`, output = `shape-${shape}-out.xlsx`
    await writeFile(join(temporary, input), source)
    const { code, result } = await invoke(['recalculate', '--input', input, '--input-sha256', sha256(source), '--output', output])
    expect(code).toBe(1)
    expect(result).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED_FORMULA' } })
    await expect(access(join(temporary, output))).rejects.toThrow()
    expect(await readFile(join(temporary, input))).toEqual(source)
  })

  it('does not mistake a scalar string containing a spill-like token for a dynamic formula', async () => {
    const source = await fixture('"A1#"')
    await writeFile(join(temporary, 'scalar-string.xlsx'), source)
    const { code, result } = await invoke(['recalculate', '--input', 'scalar-string.xlsx', '--input-sha256', sha256(source), '--output', 'scalar-string-out.xlsx'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ ok: true, formulaCount: 10, evaluatedCount: 10 })
    expect(result.cells.at(-1)).toMatchObject({ valueType: 'text', value: 'A1#' })
  })

  it('evaluates four financial outputs and typed checks, then publishes verified new caches', async () => {
    const source = await fixture()
    await writeFile(join(temporary, 'financial.xlsx'), source)
    const { code, result } = await invoke(['recalculate', '--input', 'financial.xlsx', '--input-sha256', sha256(source), '--output', 'financial-calculated.xlsx'])
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, formulaCount: 9, evaluatedCount: 9 })
    expect(code).toBe(0)
    const output = await readFile(join(temporary, 'financial-calculated.xlsx'))
    expect(result.outputSha256).toBe(sha256(output))
    expect(await readFile(join(temporary, 'financial.xlsx'))).toEqual(source)
    const imported = await readBasicWorkbook(output)
    const cells = imported.snapshot.sheets[0]!.cells
    expect(cells.B1?.formulaCachedValue).toBeCloseTo(100 / 1.1, 9)
    expect(cells.B2?.formulaCachedValue).toBeCloseTo(110, 9)
    expect(cells.B3?.formulaCachedValue).toBe(20)
    expect(cells.B4?.formulaCachedValue).toBe(50)
    expect(['B5','B6','B7','B8','B9'].map((address) => cells[address]?.formulaCachedValue)).toEqual(['OK', true, 'TRUE', '#N/A', ''])
    expect(cells.B5?.formula).toContain('IF(')
    const oldZip = await JSZip.loadAsync(source)
    const newZip = await JSZip.loadAsync(output)
    expect(await newZip.file('customXml/item1.xml')!.async('string')).toBe(await oldZip.file('customXml/item1.xml')!.async('string'))
  })

  it.each(['CATA_UNSUPPORTED(1)', 'CELL("filename")', '1/0'])('refuses incomplete or error results for %s', async (formula) => {
    const source = await fixture(formula)
    const name = `invalid-${sha256(source).slice(0, 8)}`
    await writeFile(join(temporary, `${name}.xlsx`), source)
    const { code, result } = await invoke(['recalculate', '--input', `${name}.xlsx`, '--input-sha256', sha256(source), '--output', `${name}-out.xlsx`])
    expect(code).toBe(1)
    expect(result).toMatchObject({ ok: false, error: { code: 'FORMULA_EVALUATION_FAILED' } })
    await expect(access(join(temporary, `${name}-out.xlsx`))).rejects.toThrow()
    expect(await readFile(join(temporary, `${name}.xlsx`))).toEqual(source)
  })

  it('validates source identity and keeps existing outputs intact', async () => {
    const source = await fixture()
    await writeFile(join(temporary, 'guard.xlsx'), source)
    const bad = await invoke(['recalculate', '--input', 'guard.xlsx', '--input-sha256', '0'.repeat(64), '--output', 'guard-out.xlsx'])
    expect(bad.result).toMatchObject({ ok: false, error: { code: 'DIGEST_MISMATCH' } })
    await expect(access(join(temporary, 'guard-out.xlsx'))).rejects.toThrow()
    await writeFile(join(temporary, 'guard-out.xlsx'), 'preserve')
    const exists = await invoke(['recalculate', '--input', 'guard.xlsx', '--input-sha256', sha256(source), '--output', 'guard-out.xlsx'])
    expect(exists.result).toMatchObject({ ok: false, error: { code: 'OUTPUT_EXISTS' } })
    expect(await readFile(join(temporary, 'guard-out.xlsx'), 'utf8')).toBe('preserve')
  })

  it('reports installed capabilities and fails closed without a managed engine', async () => {
    expect((await invoke(['capabilities'])).result).toMatchObject({ ok: true, operations: ['recalculate'], resultTypes: ['number', 'text', 'boolean', 'empty'] })
    expect((await invoke(['capabilities'], '')).result).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
  })

  it('rejects oversized workbooks and symlink inputs before starting the engine', async () => {
    const bytes = Buffer.alloc(32 * 1024 * 1024 + 1)
    await writeFile(join(temporary, 'large.xlsx'), bytes)
    expect((await invoke(['recalculate', '--input', 'large.xlsx', '--input-sha256', sha256(bytes), '--output', 'large-out.xlsx'])).result).toMatchObject({ ok: false, error: { code: 'FILE_LIMIT' } })
    if (process.platform !== 'win32') {
      await symlink(join(temporary, 'large.xlsx'), join(temporary, 'linked.xlsx'))
      expect((await invoke(['recalculate', '--input', 'linked.xlsx', '--input-sha256', sha256(bytes), '--output', 'linked-out.xlsx'])).result).toMatchObject({ ok: false, error: { code: 'INVALID_PATH' } })
    }
  })

  it.skipIf(process.platform === 'win32')('terminates an unresponsive engine without publishing output', async () => {
    const source = await fixture()
    const input = join(temporary, 'timeout.xlsx')
    const binary = join(temporary, 'slow-engine')
    await writeFile(input, source)
    await writeFile(binary, `#!${process.execPath}\nsetInterval(() => {}, 1000)\n`)
    await chmod(binary, 0o755)
    await expect(recalculateFile({ input, inputSha256: sha256(source), output: join(temporary, 'timeout-out.xlsx') }, binary, 50)).rejects.toMatchObject({ code: 'TIMEOUT' })
    await expect(access(join(temporary, 'timeout-out.xlsx'))).rejects.toThrow()
  })
})
