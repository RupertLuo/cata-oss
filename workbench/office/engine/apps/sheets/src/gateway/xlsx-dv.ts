/// Declarative data-validation save: the renderer snapshots the full Univer
/// rule set of a dirty sheet and this module rewrites the worksheet's
/// `<dataValidations>` section from it (mirroring the CF/filter recipe).
/// Mappings are the exact inverse of the read-side install in App.tsx.


import { parseRange } from '../domain/cell-address'
import type {
  SheetDataValidationOperator,
  SheetDataValidationState,
  SheetDataValidationType,
} from '../domain/workbook.types'

export class DvEditError extends Error {}

export interface DvCellArea {
  readonly startRow: number
  readonly endRow: number
  readonly startColumn: number
  readonly endColumn: number
}

/// One rule in the Univer data-validation model shape (validated structurally
/// here — unknown shapes fail the save rather than guess).
export interface DvWireRule {
  readonly ranges: readonly DvCellArea[]
  readonly rule: Record<string, unknown>
}

const CANONICAL_TYPE: Readonly<Record<string, SheetDataValidationType | undefined>> = {
  list: 'LIST',
  whole: 'WHOLE',
  decimal: 'DECIMAL',
  date: 'DATE',
  time: 'TIME',
  textLength: 'TEXT_LENGTH',
  none: 'NONE',
  '': 'NONE',
}

const CANONICAL_OPERATOR: Readonly<Record<string, SheetDataValidationOperator | undefined>> = {
  between: 'between',
  notBetween: 'not_between',
  equal: 'equal',
  notEqual: 'not_equal',
  greaterThan: 'greater_than',
  lessThan: 'less_than',
  greaterThanOrEqual: 'greater_than_or_equal',
  lessThanOrEqual: 'less_than_or_equal',
}

export function parseDataValidations(
  worksheetXml: string,
  sheetId: string,
  metadata?: readonly SheetDataValidationState[],
): SheetDataValidationState[] {
  if (/<x14:dataValidation\b/.test(worksheetXml)) {
    return [
      {
        id: `dv-opaque-x14-${safeValidationIdComponent(sheetId)}`,
        type: 'NONE',
        target: {
          mode: 'range',
          ranges: [
            {
              sheetId,
              bounds: { startRow: 0, startColumn: 0, endRow: 0, endColumn: 0 },
            },
          ],
        },
        persistence: { opaque: true },
      },
    ]
  }
  if (metadata !== undefined) {
    const native = parseDataValidations(worksheetXml, sheetId)
    const projected = metadata.map((validation) => {
      const target = validation.target
      const ranges =
        target.mode === 'range'
          ? target.ranges.filter((range) => range.sheetId === sheetId).map((range) => range.bounds)
          : target.sheetId !== sheetId
            ? []
            : target.columns.map((columns) => ({
                startRow: target.ignoreRows,
                endRow: 1_048_575,
                startColumn: columns.startColumn,
                endColumn: columns.endColumn,
              }))
      return { validation, ranges }
    })
    if (
      native.length !== projected.length ||
      native.some((rule) => rule.persistence?.opaque === true) ||
      projected.some(({ ranges }) => ranges.length === 0)
    ) {
      throw new DvEditError('Data-validation metadata does not match native validation rules.')
    }
    for (const [index, { validation, ranges }] of projected.entries()) {
      const observed = native[index]!
      const observedRanges =
        observed.target.mode === 'range' ? observed.target.ranges.map((range) => range.bounds) : []
      const operatorMatches =
        observed.operator === validation.operator ||
        (observed.operator === undefined && validation.operator === 'between')
      const wireType = Object.entries(CANONICAL_TYPE).find(
        ([, value]) => value === validation.type,
      )?.[0]
      const observedFormula1 = formulaText(wireType, observed.formula1, observed.listFormulaKind)
      const expectedFormula1 = formulaText(
        wireType,
        validation.formula1,
        validation.listFormulaKind,
      )
      if (
        observed.type !== validation.type ||
        !operatorMatches ||
        JSON.stringify(observedRanges) !== JSON.stringify(ranges) ||
        observedFormula1 !== expectedFormula1 ||
        formulaText(wireType, observed.formula2) !== formulaText(wireType, validation.formula2) ||
        (validation.type === 'LIST' && observed.listFormulaKind !== validation.listFormulaKind)
      ) {
        throw new DvEditError('Data-validation metadata does not match native validation rules.')
      }
    }
    return [...metadata]
  }
  const section = /<dataValidations\b[^>]*>([\s\S]*?)<\/dataValidations>/.exec(worksheetXml)?.[1]
  if (section === undefined) return []
  const result: SheetDataValidationState[] = []
  let serial = 0
  for (const match of section.matchAll(
    /<dataValidation\b([^>]*?)(?:\/\s*>|>([\s\S]*?)<\/dataValidation>)/g,
  )) {
    serial += 1
    const attributes = match[1] ?? ''
    const body = match[2] ?? ''
    const unsupportedAttributes = [
      ...attributes.matchAll(/([A-Za-z_:][A-Za-z0-9_.:-]*)="[^"]*"/g),
    ].some((attribute) => !['type', 'operator', 'sqref'].includes(attribute[1] ?? ''))
    const unsupportedBody =
      body.replace(/<formula[12]>[\s\S]*?<\/formula[12]>/g, '').trim().length > 0
    const rawType = xmlAttribute(attributes, 'type') ?? ''
    const type = CANONICAL_TYPE[rawType]
    const sqref = xmlAttribute(attributes, 'sqref')
    if (sqref === undefined) throw new DvEditError('Native data validation has no sqref.')
    const ranges = sqref
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((reference) => {
        let bounds
        try {
          bounds = parseRange(reference.replaceAll('$', '').toUpperCase())
        } catch {
          throw new DvEditError(`Unsupported data-validation range "${reference}".`)
        }
        if (bounds.endRow > 1_048_575 || bounds.endColumn > 16_383) {
          throw new DvEditError(`Unsupported data-validation range "${reference}".`)
        }
        return { sheetId, bounds }
      })
    if (ranges.length === 0) throw new DvEditError('Native data validation has no ranges.')
    if (type === undefined) {
      result.push({
        id: `dv-native-${safeValidationIdComponent(sheetId)}-${serial}`,
        type: 'NONE',
        target: { mode: 'range', ranges },
        persistence: { opaque: true },
      })
      continue
    }
    const operatorRaw = xmlAttribute(attributes, 'operator')
    const operator = operatorRaw === undefined ? undefined : CANONICAL_OPERATOR[operatorRaw]
    if (operatorRaw !== undefined && operator === undefined) {
      result.push({
        id: `dv-native-${safeValidationIdComponent(sheetId)}-${serial}`,
        type: 'NONE',
        target: { mode: 'range', ranges },
        persistence: { opaque: true },
      })
      continue
    }
    const formula1 = formula(body, 'formula1', type === 'LIST')
    const formula2 = formula(body, 'formula2', false)
    const listFormulaKind =
      type === 'LIST' && formula1 !== undefined ? listFormulaKindFromNative(body) : undefined
    result.push({
      id: `dv-native-${safeValidationIdComponent(sheetId)}-${serial}`,
      type,
      target: { mode: 'range', ranges },
      ...(operator === undefined ? {} : { operator }),
      ...(formula1 === undefined ? {} : { formula1 }),
      ...(formula2 === undefined ? {} : { formula2 }),
      ...(listFormulaKind === undefined ? {} : { listFormulaKind }),
      ...(unsupportedAttributes || unsupportedBody ? { persistence: { opaque: true } } : {}),
    })
  }
  return result
}

function safeValidationIdComponent(value: string): string {
  return [...new TextEncoder().encode(value)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

function xmlAttribute(attributes: string, name: string): string | undefined {
  const value = new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1]
  return value === undefined ? undefined : decodeXml(value)
}

function formula(body: string, tag: string, list: boolean): string | undefined {
  const raw = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(body)?.[1]
  if (raw === undefined) return undefined
  const decoded = decodeXml(raw)
  return list && decoded.length >= 2 && decoded.startsWith('"') && decoded.endsWith('"')
    ? decoded.slice(1, -1).replaceAll('""', '"')
    : decoded
}

function listFormulaKindFromNative(body: string): 'literal' | 'reference' {
  const raw = /<formula1>([\s\S]*?)<\/formula1>/.exec(body)?.[1]
  const decoded = decodeXml(raw ?? '')
  return decoded.length >= 2 && decoded.startsWith('"') && decoded.endsWith('"')
    ? 'literal'
    : 'reference'
}

function decodeXml(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

const DV_TYPES = new Set(['whole', 'decimal', 'list', 'date', 'time', 'textLength', 'custom'])
const DV_OPERATORS = new Set([
  'between',
  'notBetween',
  'equal',
  'notEqual',
  'greaterThan',
  'greaterThanOrEqual',
  'lessThan',
  'lessThanOrEqual',
])
/// Univer DataValidationErrorStyle: INFO=0, STOP=1 (OOXML default), WARNING=2.
const DV_ERROR_STYLE_NAMES: Record<number, string | undefined> = {
  0: 'information',
  1: undefined,
  2: 'warning',
}

export function applyDvRules(worksheetXml: string, rules: readonly DvWireRule[]): string {
  if (/<x14:dataValidation\b/.test(worksheetXml)) {
    throw new DvEditError(
      'This sheet has extended (x14) data validation — editing its rules is not ' +
        'supported yet.',
    )
  }
  const xml = worksheetXml.replace(
    /<dataValidations\b[^>]*>[\s\S]*?<\/dataValidations>|<dataValidations\b[^>]*\/>/g,
    '',
  )
  if (rules.length === 0) return xml

  const body = rules.map(serializeRule).join('')
  const section = `<dataValidations count="${rules.length}">${body}</dataValidations>`
  const anchor =
    /<hyperlinks\b|<printOptions\b|<pageMargins\b|<pageSetup\b|<headerFooter\b|<rowBreaks\b|<colBreaks\b|<drawing\b|<legacyDrawing\b|<picture\b|<oleObjects\b|<tableParts\b|<extLst\b/.exec(
      xml,
    )
  if (anchor) {
    return xml.slice(0, anchor.index) + section + xml.slice(anchor.index)
  }
  const end = xml.lastIndexOf('</worksheet>')
  if (end === -1) throw new DvEditError('Worksheet has no closing element.')
  return xml.slice(0, end) + section + xml.slice(end)
}

function serializeRule(wireRule: DvWireRule): string {
  if (wireRule.ranges.length === 0) {
    throw new DvEditError('A data-validation rule has no ranges.')
  }
  const rule = wireRule.rule
  const rawType = String(rule.type ?? '')
  if (rawType === 'checkbox' || rawType === 'listMultiple') {
    throw new DvEditError(
      `${rawType === 'checkbox' ? 'Checkbox' : 'Multi-select list'} rules are ` +
        'Univer-only and cannot be saved to xlsx — delete the rule before saving.',
    )
  }
  // 'any' is the read-side mapping of OOXML type="none" (no constraint, just
  // messages); it round-trips back to the default, attribute-less form.
  const type = rawType === 'any' || rawType === 'none' ? undefined : rawType
  if (type !== undefined && !DV_TYPES.has(type)) {
    throw new DvEditError(`Unsupported data-validation type "${rawType}".`)
  }

  const attrs: string[] = []
  if (type !== undefined) attrs.push(`type="${type}"`)
  const operator = rule.operator === undefined ? undefined : String(rule.operator)
  if (operator !== undefined && operator !== '') {
    if (!DV_OPERATORS.has(operator)) {
      throw new DvEditError(`Unsupported data-validation operator "${operator}".`)
    }
    // "between" is the OOXML default; only operator-carrying types keep it.
    if (operator !== 'between' && type !== undefined && type !== 'list' && type !== 'custom') {
      attrs.push(`operator="${operator}"`)
    }
  }
  if (rule.allowBlank === true) attrs.push('allowBlank="1"')
  // OOXML's showDropDown="1" SUPPRESSES the in-cell dropdown (inverted name);
  // Univer's showDropDown means what it says.
  if (type === 'list' && rule.showDropDown === false) attrs.push('showDropDown="1"')
  if (rule.showInputMessage === true) attrs.push('showInputMessage="1"')
  if (rule.showErrorMessage === true) attrs.push('showErrorMessage="1"')
  const errorStyle = errorStyleName(rule.errorStyle)
  if (errorStyle !== undefined) attrs.push(`errorStyle="${errorStyle}"`)
  for (const [key, attribute] of [
    ['errorTitle', 'errorTitle'],
    ['error', 'error'],
    ['promptTitle', 'promptTitle'],
    ['prompt', 'prompt'],
  ] as const) {
    const value = rule[key]
    if (typeof value === 'string' && value.length > 0) {
      attrs.push(`${attribute}="${escapeXmlAttribute(value)}"`)
    }
  }
  attrs.push(`sqref="${wireRule.ranges.map(toRef).join(' ')}"`)

  const formulas = serializeFormulas(type, rule)
  return formulas === ''
    ? `<dataValidation ${attrs.join(' ')}/>`
    : `<dataValidation ${attrs.join(' ')}>${formulas}</dataValidation>`
}

function errorStyleName(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const style = Number(value)
  if (!(style in DV_ERROR_STYLE_NAMES)) {
    throw new DvEditError(`Unsupported data-validation error style "${String(value)}".`)
  }
  return DV_ERROR_STYLE_NAMES[style]
}

function serializeFormulas(type: string | undefined, rule: Record<string, unknown>): string {
  const listFormulaKind =
    rule.listFormulaKind === 'literal' || rule.listFormulaKind === 'reference'
      ? rule.listFormulaKind
      : undefined
  const formula1 = formulaText(type, rule.formula1, listFormulaKind)
  const formula2 = formulaText(type, rule.formula2)
  return (
    (formula1 === undefined ? '' : `<formula1>${escapeXmlText(formula1)}</formula1>`) +
    (formula2 === undefined ? '' : `<formula2>${escapeXmlText(formula2)}</formula2>`)
  )
}

/// Inverse of the install-side formula transforms: list literals regain their
/// quotes, `=`-prefixed references/formulas lose the prefix, and panel-edited
/// date/time strings become Excel serial numbers.
function formulaText(
  type: string | undefined,
  raw: unknown,
  listFormulaKind?: 'literal' | 'reference',
): string | undefined {
  if (raw === undefined || raw === null) return undefined
  const text = String(raw)
  if (text === '') return undefined
  if (type === 'list') {
    const reference =
      listFormulaKind === 'reference' || (listFormulaKind === undefined && text.startsWith('='))
    if (!reference && /["\r\n]/.test(text)) {
      throw new DvEditError('Inline LIST literals cannot contain quotes or line breaks.')
    }
    return reference ? (text.startsWith('=') ? text.slice(1) : text) : `"${text}"`
  }
  if (type === 'custom') {
    return text.startsWith('=') ? text.slice(1) : text
  }
  if (type === 'date') {
    const serial = dateToSerial(text)
    if (serial !== undefined) return String(serial)
  }
  if (type === 'time') {
    const fraction = timeToFraction(text)
    if (fraction !== undefined) return String(fraction)
  }
  return text.startsWith('=') ? text.slice(1) : text
}

/// 'YYYY-MM-DD[ HH:mm[:ss]]' (or slashes) → Excel serial (days since
/// 1899-12-30). Plain numbers and references pass through untouched.
function dateToSerial(text: string): number | undefined {
  const match =
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(
      text.trim(),
    )
  if (!match) return undefined
  const [, year, month, day, hour, minute, second] = match
  const days =
    (Date.UTC(Number(year), Number(month) - 1, Number(day)) - Date.UTC(1899, 11, 30)) / 86_400_000
  const seconds = Number(hour ?? 0) * 3600 + Number(minute ?? 0) * 60 + Number(second ?? 0)
  return seconds === 0 ? days : days + seconds / 86_400
}

function timeToFraction(text: string): number | undefined {
  const match = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(text.trim())
  if (!match) return undefined
  const [, hour, minute, second] = match
  return (Number(hour) * 3600 + Number(minute) * 60 + Number(second ?? 0)) / 86_400
}

function toRef(range: DvCellArea): string {
  const start = `${columnToLetters(range.startColumn)}${range.startRow + 1}`
  return range.startRow === range.endRow && range.startColumn === range.endColumn
    ? start
    : `${start}:${columnToLetters(range.endColumn)}${range.endRow + 1}`
}

function columnToLetters(column: number): string {
  let letters = ''
  let remaining = column + 1
  while (remaining > 0) {
    remaining -= 1
    letters = String.fromCharCode(65 + (remaining % 26)) + letters
    remaining = Math.floor(remaining / 26)
  }
  return letters
}

function escapeXmlText(input: string): string {
  return input.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function escapeXmlAttribute(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\n', '&#10;')
}
