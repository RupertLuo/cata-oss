import { DEFINED_NAME_CONTINUATION_CLASS_SOURCE } from './defined-name-lexical'
import { sheetNamesEqual } from './sheet-identity'

const UNQUOTED_SHEET_NAME_SOURCE = '[\\p{L}_][\\p{L}\\p{M}\\p{N}_.]*'
const EXTERNAL_BOOK_SOURCE = '\\[[^\\]\\r\\n]+\\]'
const QUALIFIER_SOURCE =
  `(?:'(?:[^']|'')+'|(?:${EXTERNAL_BOOK_SOURCE})?${UNQUOTED_SHEET_NAME_SOURCE}` +
  `(?::(?:${EXTERNAL_BOOK_SOURCE})?${UNQUOTED_SHEET_NAME_SOURCE})?)`
const A1_TOKEN_SOURCE =
  '(?:\\$?[A-Z]{1,3}\\$?[0-9]+(?::\\$?[A-Z]{1,3}\\$?[0-9]+)?' +
  '|\\$?[A-Z]{1,3}:\\$?[A-Z]{1,3}' +
  '|\\$?[0-9]+:\\$?[0-9]+)' +
  `(?![${DEFINED_NAME_CONTINUATION_CLASS_SOURCE}]|\\()`
const FORMULA_TOKEN_LEAD_SOURCE = `[^${DEFINED_NAME_CONTINUATION_CLASS_SOURCE}$'!:\\]]`

// Capture compatibility is intentional: lead, qualifier, A1 token. Callers
// that transform coordinates share this recognizer with rename/delete paths.
export const FORMULA_REFERENCE_PATTERN = new RegExp(
  `(^|${FORMULA_TOKEN_LEAD_SOURCE})(?:(${QUALIFIER_SOURCE})!)?(${A1_TOKEN_SOURCE})`,
  'giu',
)

const FORMULA_QUALIFIER_PATTERN = new RegExp(
  `(^|${FORMULA_TOKEN_LEAD_SOURCE})(${QUALIFIER_SOURCE})!`,
  'giu',
)
const A1_TOKEN_AT_START_PATTERN = new RegExp(`^(${A1_TOKEN_SOURCE})`, 'iu')

export interface ParsedFormulaQualifier {
  readonly raw: string
  readonly external: boolean
  readonly endpoints: readonly string[]
}

export interface FormulaReferenceMatch {
  readonly qualifier: string | undefined
  readonly parsedQualifier: ParsedFormulaQualifier | undefined
  readonly token: string
}

export function parseFormulaQualifier(qualifier: string): ParsedFormulaQualifier {
  const value = qualifier.startsWith("'") ? qualifier.slice(1, -1).replaceAll("''", "'") : qualifier
  const external = /\[[^\]\r\n]+\]/u.test(value)
  return {
    raw: qualifier,
    external,
    endpoints: external ? [] : value.split(':'),
  }
}

function quotedQualifierEnd(formula: string, start: number): number | null {
  let index = start + 1
  while (index < formula.length) {
    if (formula[index] !== "'") {
      index += 1
      continue
    }
    if (formula[index + 1] === "'") {
      index += 2
      continue
    }
    return formula[index + 1] === '!' ? index + 2 : index + 1
  }
  return null
}

function externalQualifierEnd(formula: string, start: number): number | null {
  const close = formula.indexOf(']', start + 1)
  if (close < 0) return null
  const suffix = formula.slice(close + 1)
  const match = new RegExp(
    `^${UNQUOTED_SHEET_NAME_SOURCE}` +
      `(?::(?:${EXTERNAL_BOOK_SOURCE})?${UNQUOTED_SHEET_NAME_SOURCE})?!`,
    'u',
  ).exec(suffix)
  return match ? close + 1 + match[0].length : null
}

function structuredReferenceEnd(formula: string, start: number): number | null {
  let depth = 0
  for (let index = start; index < formula.length; index += 1) {
    if (formula[index] === '[') depth += 1
    else if (formula[index] === ']') {
      depth -= 1
      if (depth === 0) return index + 1
    }
  }
  return null
}

interface FormulaSegment {
  readonly text: string
  readonly code: boolean
  readonly structured: boolean
}

function scanFormulaSegments(formula: string): readonly FormulaSegment[] | null {
  const segments: FormulaSegment[] = []
  let codeStart = 0
  let index = 0
  while (index < formula.length) {
    if (formula[index] === "'") {
      const end = quotedQualifierEnd(formula, index)
      if (end === null) return null
      index = end
      continue
    }
    if (formula[index] === '[') {
      const externalEnd = externalQualifierEnd(formula, index)
      if (externalEnd !== null) {
        index = externalEnd
        continue
      }
      const end = structuredReferenceEnd(formula, index)
      if (end === null) return null
      segments.push({ text: formula.slice(codeStart, index), code: true, structured: false })
      segments.push({ text: formula.slice(index, end), code: false, structured: true })
      codeStart = end
      index = end
      continue
    }
    if (formula[index] === ']') return null
    if (formula[index] !== '"') {
      index += 1
      continue
    }
    segments.push({ text: formula.slice(codeStart, index), code: true, structured: false })
    const literalStart = index
    index += 1
    let closed = false
    while (index < formula.length) {
      if (formula[index] !== '"') {
        index += 1
        continue
      }
      if (formula[index + 1] === '"') {
        index += 2
        continue
      }
      index += 1
      closed = true
      break
    }
    if (!closed) return null
    segments.push({ text: formula.slice(literalStart, index), code: false, structured: false })
    codeStart = index
  }
  segments.push({ text: formula.slice(codeStart), code: true, structured: false })
  return segments
}

export interface FormulaScanMetadata {
  readonly unambiguous: boolean
  readonly containsStructuredReferences: boolean
}

export function formulaScanMetadata(formula: string): FormulaScanMetadata {
  const segments = scanFormulaSegments(formula)
  return {
    unambiguous: segments !== null,
    containsStructuredReferences: segments?.some((segment) => segment.structured) ?? false,
  }
}

export function formulaCodeIsUnambiguous(formula: string): boolean {
  return formulaScanMetadata(formula).unambiguous
}

/**
 * Applies a transformation only to actual formula code. String literals and
 * balanced/nested table structured-reference regions are copied byte-for-byte.
 * External workbook qualifiers remain code for classification by the shared
 * qualifier parser before any local rewrite.
 */
export function transformFormulaCode(
  formula: string,
  transform: (segment: string) => string,
): string {
  const segments = scanFormulaSegments(formula)
  if (segments === null) return formula
  return segments.map((segment) => (segment.code ? transform(segment.text) : segment.text)).join('')
}

export function visitFormulaReferences(
  formula: string,
  visitor: (reference: FormulaReferenceMatch) => void,
): boolean {
  if (!formulaCodeIsUnambiguous(formula)) return false
  transformFormulaCode(formula, (segment) => {
    for (const match of segment.matchAll(FORMULA_REFERENCE_PATTERN)) {
      const qualifier = match[2]
      visitor({
        qualifier,
        parsedQualifier: qualifier === undefined ? undefined : parseFormulaQualifier(qualifier),
        token: match[3]!,
      })
    }
    return segment
  })
  return true
}

/** Visits every explicit sheet qualifier, including non-A1/R1C1 constructs. */
export function visitFormulaQualifiers(
  formula: string,
  visitor: (qualifier: ParsedFormulaQualifier, token: string | undefined) => void,
): boolean {
  if (!formulaCodeIsUnambiguous(formula)) return false
  transformFormulaCode(formula, (segment) => {
    for (const match of segment.matchAll(FORMULA_QUALIFIER_PATTERN)) {
      const remainder = segment.slice(match.index + match[0].length)
      visitor(parseFormulaQualifier(match[2]!), A1_TOKEN_AT_START_PATTERN.exec(remainder)?.[1])
    }
    return segment
  })
  return true
}

export function qualifierMatches(qualifier: string, sheetName: string): boolean {
  const parsed = parseFormulaQualifier(qualifier)
  return (
    !parsed.external && parsed.endpoints.some((endpoint) => sheetNamesEqual(endpoint, sheetName))
  )
}

/** Quotes a sheet name for use as a formula qualifier when Excel requires it. */
export function formatSheetQualifier(name: string): string {
  const needsQuoting =
    !/^[\p{L}_][\p{L}\p{M}\p{N}_.]*$/u.test(name) ||
    /^[A-Za-z]{1,3}[0-9]+$/.test(name) ||
    /^(?:TRUE|FALSE)$/i.test(name) ||
    /^R[0-9]*C[0-9]*$/i.test(name)
  return needsQuoting ? `'${name.replaceAll("'", "''")}'` : name
}

/** Rewrites every local qualifier while preserving literals/external books. */
export function renameSheetInFormula(formula: string, oldName: string, newName: string): string {
  return transformFormulaCode(formula, (segment) =>
    segment.replace(FORMULA_QUALIFIER_PATTERN, (full, lead: string, qualifier: string) => {
      const parsed = parseFormulaQualifier(qualifier)
      if (parsed.external) return full
      let changed = false
      const endpoints = parsed.endpoints.map((endpoint) => {
        if (!sheetNamesEqual(endpoint, oldName)) return endpoint
        changed = true
        return newName
      })
      if (!changed) return full
      return `${lead}${formatSheetQualifier(endpoints.join(':'))}!`
    }),
  )
}

/** True when a non-literal formula segment references the named local sheet. */
export function formulaReferencesSheet(formula: string, sheetName: string): boolean {
  let found = false
  const complete = visitFormulaQualifiers(formula, (qualifier) => {
    if (
      !qualifier.external &&
      qualifier.endpoints.some((endpoint) => sheetNamesEqual(endpoint, sheetName))
    )
      found = true
  })
  return !complete || found
}
