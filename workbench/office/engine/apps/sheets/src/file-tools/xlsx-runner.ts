// File-only authoring boundary. No Electron editor, session, IPC, network or model context.
import { constants } from 'node:fs'
import { link, lstat, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { parseAddress } from '../domain/cell-address'
import { XlsxSidecarClient } from '../main/xlsx-sidecar-client'
import {
  applyCellEditsToXlsx, assertOnlyTouchedEntriesChanged, createBufferEntrySource,
  readBasicWorkbook, readBasicWorkbookFromSource, sha256,
  type SheetFormulaValues,
} from '../gateway/xlsx-gateway'

export const LIMITS = Object.freeze({ maxInputBytes: 32 * 1024 * 1024, maxFormulaCells: 20_000, maxCells: 250_000, timeoutMs: 60_000 })
class FileToolError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) { super(message) }
}
const fail = (code: string, message: string, details?: unknown): never => { throw new FileToolError(code, message, details) }
type Options = { input: string; inputSha256: string; output: string }
type Formula = { sheet: string; address: string; row: number; column: number; formula: string }
type RawCell = { sheet: string; row: number; column: number; isFormula: boolean; valueType: string; rawValue: unknown }
const keyOf = (cell: { sheet: string; row: number; column: number }) => JSON.stringify([cell.sheet, cell.row, cell.column])

async function regularFile(path: string) {
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink()) fail('INVALID_PATH', 'A regular non-symlink file is required.')
  return info
}

// Resolve every path component under the calling task's cwd. The output parent must exist.
async function taskPath(value: string, output = false) {
  const cwd = await realpath(process.cwd())
  const lexical = isAbsolute(value) ? relative(process.cwd(), value) : value
  if (!lexical || lexical.split(/[\\/]/).some((part) => !part || part === '.' || part === '..')) {
    fail('INVALID_PATH', 'Use a path within the current task directory without traversal.')
  }
  const path = resolve(cwd, lexical)
  if (!path.startsWith(`${cwd}${sep}`) || !path.toLowerCase().endsWith('.xlsx')) fail('INVALID_PATH', 'A task-local .xlsx path is required.')
  const parts = relative(cwd, path).split(sep)
  let parent = cwd
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part)
    const info = await lstat(parent)
    if (!info.isDirectory() || info.isSymbolicLink()) fail('INVALID_PATH', 'Symlink directories are not supported.')
  }
  if (output) {
    try { await lstat(path); fail('OUTPUT_EXISTS', 'Choose a new output file; existing files are never overwritten.') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  } else await regularFile(path)
  return path
}

async function inputBytes(path: string) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const before = await file.stat()
    if (!before.isFile() || before.size === 0 || before.size > LIMITS.maxInputBytes) fail('FILE_LIMIT', 'Workbook must be nonempty and at most 32 MiB.')
    // Read through a fixed-size buffer so a concurrent grow cannot allocate beyond the limit.
    const buffer = Buffer.alloc(before.size + 1)
    let length = 0
    while (length < buffer.length) {
      const result = await file.read(buffer, length, buffer.length - length, length)
      if (!result.bytesRead) break
      length += result.bytesRead
    }
    const after = await file.stat()
    if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) fail('SOURCE_CHANGED', 'Workbook changed while it was being read.')
    return buffer.subarray(0, length)
  } finally { await file.close() }
}

// The cache writer enumerates plain scalar <f> nodes. Reject shapes that it
// cannot enumerate completely instead of declaring a partial/zero-cell success.
async function readScalarFormulaWorkbook(source: Buffer) {
  const archive = await createBufferEntrySource(source)
  const inspected = new Map<string, number>()
  const parser = new XMLParser({
    preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '',
    parseTagValue: false, parseAttributeValue: false, trimValues: false,
    commentPropName: '#comment', cdataPropName: '#cdata',
  })
  const imported = await readBasicWorkbookFromSource({
    ...archive,
    readText: async (part) => {
      const xml = await archive.readText(part)
      if (inspected.has(part) || !/<(?:[^\s<>/?:]+:)?(?:workbook|worksheet)(?=[\s>])/.test(xml)) return xml
      const unsupported = (reason: string): never => fail(
        'UNSUPPORTED_FORMULA',
        `Workbook uses an unsupported formula representation (${reason}). No output file was created.`,
        { part, reason },
      )
      if (XMLValidator.validate(xml) !== true) unsupported('invalid-worksheet-xml')
      type XmlNode = Record<string, unknown>
      const pending = [...parser.parse(xml) as XmlNode[]]
      let count = 0
      while (pending.length) {
        const node = pending.pop()!
        const tag = Object.keys(node).find((key) => !key.startsWith('#') && !key.startsWith('?') && key !== ':@')
        if (!tag) continue
        const local = tag.split(':').at(-1)!
        if (tag.includes(':') && ['workbook', 'sheets', 'sheet', 'worksheet', 'sheetData', 'row', 'c', 'f', 'v', 'is', 't'].includes(local)) unsupported('prefixed-spreadsheet-elements')
        const children = node[tag] as XmlNode[]
        const attributes = (node[':@'] ?? {}) as Record<string, string>
        if (local === 'c' && (attributes.cm !== undefined || attributes.vm !== undefined)) unsupported('cell-metadata-or-spill')
        if (local === 'f') {
          if (attributes.t !== undefined && attributes.t !== 'normal') unsupported(`formula-type-${attributes.t}`)
          if (attributes.si !== undefined || attributes.ref !== undefined) unsupported('shared-array-or-spill-range')
          if (!Array.isArray(children) || children.some((child) => Object.keys(child).some((key) => key !== '#text'))) unsupported('non-text-formula')
          const formula = children.map((child) => String(child['#text'] ?? '')).join('')
          if (!formula.trim()) unsupported('empty-or-shared-follower')
          // Ignore string literals: a formula returning "A1#" is scalar text.
          const code = formula.replace(/"(?:[^"]|"")*"/g, '""')
          if (/(?:\$?[A-Z]{1,3}\$?[1-9]\d*|\))\s*#/i.test(code) || /\b(?:_xlfn\.)?(?:_xlws\.)?(?:FILTER|SORT|SORTBY|UNIQUE|SEQUENCE|RANDARRAY|TAKE|DROP|EXPAND|HSTACK|VSTACK|CHOOSECOLS|CHOOSEROWS|WRAPROWS|WRAPCOLS|TOROW|TOCOL)\s*\(/i.test(code)) unsupported('dynamic-array-or-spill')
          count += 1
          if (count > LIMITS.maxFormulaCells) fail('FORMULA_LIMIT', 'Workbook exceeds 20,000 formula cells.')
        }
        if (Array.isArray(children)) for (const child of children) pending.push(child)
      }
      inspected.set(part, count)
      return xml
    },
  })
  return { imported, formulaCount: [...inspected.values()].reduce((total, count) => total + count, 0) }
}

function formulasOf(imported: Awaited<ReturnType<typeof readBasicWorkbook>>) {
  const formulas: Formula[] = []
  let count = 0
  for (const sheet of imported.snapshot.sheets) for (const [address, cell] of Object.entries(sheet.cells)) {
    if (++count > LIMITS.maxCells) fail('CELL_LIMIT', 'Workbook exceeds 250,000 stored cells.')
    const { row, column } = parseAddress(address)
    if (!Number.isSafeInteger(row) || row < 0 || row >= 1_048_576 || column < 0 || column >= 16_384) fail('INVALID_RANGE', 'Workbook cell coordinates are outside XLSX limits.')
    if (cell.formula) {
      formulas.push({ sheet: sheet.name, address, row, column, formula: cell.formula })
      if (formulas.length > LIMITS.maxFormulaCells) fail('FORMULA_LIMIT', 'Workbook exceeds 20,000 formula cells.')
    }
  }
  return formulas
}

function checkedValues(result: unknown, formulas: Formula[]) {
  if (!result || typeof result !== 'object' || !Array.isArray((result as { cells?: unknown }).cells)) fail('ENGINE_PROTOCOL', 'Formula engine returned an invalid result.')
  const cells = (result as { cells: RawCell[] }).cells
  const expected = new Map(formulas.map((formula) => [keyOf(formula), formula]))
  const found = new Map<string, RawCell>()
  for (const cell of cells) {
    if (!cell || typeof cell !== 'object' || !expected.has(keyOf(cell)) || found.has(keyOf(cell))) fail('ENGINE_PROTOCOL', 'Formula engine returned unexpected or repeated coordinates.')
    found.set(keyOf(cell), cell)
  }
  const failures: { sheet: string; address: string; reason: string }[] = []
  const values = new Map<string, SheetFormulaValues['cells'][number][]>()
  const results = []
  for (const formula of formulas) {
    const cell = found.get(keyOf(formula))
    const valid = cell?.isFormula === true && (
      (cell.valueType === 'number' && typeof cell.rawValue === 'number' && Number.isFinite(cell.rawValue)) ||
      (cell.valueType === 'text' && typeof cell.rawValue === 'string') ||
      (cell.valueType === 'boolean' && typeof cell.rawValue === 'boolean') ||
      (cell.valueType === 'empty' && cell.rawValue === null)
    )
    if (!valid) {
      failures.push({ sheet: formula.sheet, address: formula.address, reason: !cell ? 'missing-result' : cell.valueType === 'error' ? String(cell.rawValue).slice(0, 128) : 'unsupported-result' })
      continue
    }
    const value = cell!.rawValue as string | number | boolean | null
    const sheet = values.get(formula.sheet) ?? []
    sheet.push({ row: formula.row, column: formula.column, value })
    values.set(formula.sheet, sheet)
    results.push({ sheet: formula.sheet, address: formula.address, valueType: cell!.valueType, value })
  }
  if (failures.length) fail('FORMULA_EVALUATION_FAILED', 'Some formulas could not be evaluated. No output file was created.', { total: failures.length, cells: failures.slice(0, 100) })
  return { values: [...values].map(([sheetName, cells]) => ({ sheetName, cells })), results }
}

export async function recalculateFile(options: Options, sidecarPath: string, timeoutMs: number = LIMITS.timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > LIMITS.timeoutMs) fail('INVALID_TIMEOUT', 'Timeout must be between 1 and 60000 milliseconds.')
  if (!/^[a-f0-9]{64}$/.test(options.inputSha256)) fail('INVALID_DIGEST', 'input-sha256 must contain 64 lowercase hexadecimal characters.')
  await regularFile(sidecarPath)
  const input = await taskPath(options.input)
  const output = await taskPath(options.output, true)
  if (input === output) fail('INVALID_PATH', 'Output must be a new file.')
  const source = await inputBytes(input)
  if (sha256(source) !== options.inputSha256) fail('DIGEST_MISMATCH', 'Input digest does not match the requested workbook.')
  const temporary = await mkdtemp(join(tmpdir(), 'cata-xlsx-'))
  const client = new XlsxSidecarClient(sidecarPath)
  const expiresAt = Date.now() + timeoutMs
  let timedOut = false
  const timeout = setTimeout(() => { timedOut = true; client.stop() }, timeoutMs)
  const deadline = () => { if (timedOut || Date.now() >= expiresAt) fail('TIMEOUT', 'Workbook recalculation exceeded its deadline.') }
  let publishTemp: string | undefined
  try {
    // The engine only sees a frozen private copy; concurrent edits to the task file cannot change evaluation.
    const frozen = join(temporary, 'input.xlsx')
    await writeFile(frozen, source, { flag: 'wx', mode: 0o600 })
    const { imported, formulaCount } = await readScalarFormulaWorkbook(source)
    const formulas = formulasOf(imported)
    if (formulas.length !== formulaCount) fail('UNSUPPORTED_FORMULA', 'The workbook reader could not enumerate every formula. No output file was created.')
    deadline()
    const response = formulas.length ? await client.recalcCells({
      path: frozen, edits: [], reads: formulas.map(({ sheet, row, column }) => ({ sheet, range: { startRow: row, endRow: row, startColumn: column, endColumn: column } })),
    }) : { cells: [] }
    deadline()
    const evaluated = checkedValues(response, formulas)
    const mutation = formulas.length ? await applyCellEditsToXlsx(source, [], [], [], undefined, [], [], [], [], [], null, [], [], evaluated.values) : null
    if (mutation) assertOnlyTouchedEntriesChanged(mutation)
    const outputBytes = mutation?.buffer ?? source
    if (outputBytes.length > LIMITS.maxInputBytes) fail('FILE_LIMIT', 'Recalculated output exceeds 32 MiB.')
    // Verify saved formulas and scalar caches through the production OOXML reader before publishing.
    const reopened = await readBasicWorkbook(outputBytes)
    const actual = new Map(reopened.snapshot.sheets.map((sheet) => [sheet.name, sheet]))
    for (const result of evaluated.results) {
      const cell = actual.get(result.sheet)?.cells[result.address]
      const original = imported.snapshot.sheets.find((sheet) => sheet.name === result.sheet)?.cells[result.address]
      if (cell?.formula !== original?.formula || (cell?.formulaCachedValue ?? null) !== result.value) fail('CACHE_VALIDATION_FAILED', 'Saved formula cache did not match the evaluated result.')
    }
    if (sha256(await inputBytes(input)) !== options.inputSha256) fail('SOURCE_CHANGED', 'Input changed during recalculation; no output was published.')
    await taskPath(options.output, true)
    deadline()
    const outputDirectory = await mkdtemp(join(dirname(output), '.cata-xlsx-'))
    publishTemp = outputDirectory
    const staged = join(outputDirectory, 'result.xlsx')
    const file = await open(staged, 'wx', 0o600)
    try { await file.writeFile(outputBytes); await file.sync() } finally { await file.close() }
    deadline()
    // An exclusive hard-link promotion is atomic and cannot overwrite a concurrently created output.
    await link(staged, output)
    return { version: 1, ok: true, engine: 'Cata IronCalc', inputSha256: options.inputSha256, output, outputSha256: sha256(outputBytes), formulaCount: formulas.length, evaluatedCount: evaluated.results.length, cells: evaluated.results }
  } catch (error) {
    if (timedOut) fail('TIMEOUT', 'Workbook recalculation exceeded 60 seconds.')
    throw error
  } finally {
    clearTimeout(timeout)
    client.stop()
    await rm(temporary, { recursive: true, force: true })
    if (publishTemp) await rm(publishTemp, { recursive: true, force: true })
  }
}

export async function runCli(args: string[], env: NodeJS.ProcessEnv = process.env) {
  try {
    const sidecar = env.CATALYST_XLSX_SIDECAR_PATH
    if (!sidecar || !isAbsolute(sidecar)) throw new FileToolError('UNAVAILABLE', 'The managed XLSX sidecar is unavailable.')
    await regularFile(sidecar)
    if (args.length === 1 && args[0] === 'capabilities') return { version: 1, ok: true, available: true, engine: 'Cata IronCalc', operations: ['recalculate'], resultTypes: ['number', 'text', 'boolean', 'empty'], limits: LIMITS }
    if (args[0] !== 'recalculate' || args.length !== 7) fail('INVALID_ARGUMENTS', 'Use capabilities, or recalculate --input file.xlsx --input-sha256 SHA256 --output new.xlsx.')
    const fields = new Map<string, string>()
    for (let index = 1; index < args.length; index += 2) {
      if (!['--input', '--input-sha256', '--output'].includes(args[index]!) || fields.has(args[index]!) || !args[index + 1]) fail('INVALID_ARGUMENTS', 'Invalid or duplicate command argument.')
      fields.set(args[index]!, args[index + 1]!)
    }
    return await recalculateFile({ input: fields.get('--input')!, inputSha256: fields.get('--input-sha256')!, output: fields.get('--output')! }, sidecar)
  } catch (error) {
    return { version: 1, ok: false, error: error instanceof FileToolError ? { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } : { code: 'RECALCULATION_FAILED', message: 'Workbook processing failed; no successful recalculation is available.' } }
  }
}
