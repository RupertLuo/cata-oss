import { columnIndex, columnLabel } from './cell-address'
import {
  FORMULA_REFERENCE_PATTERN,
  parseFormulaQualifier,
  qualifierMatches,
  transformFormulaCode,
} from './formula-sheet-reference'
import type { StructuralOperation } from './workbook-dsl'

/**
 * Rewrites A1-style references in a formula after rows/columns shift, the way
 * Excel does for structural edits: every reference to the shifted region
 * moves (absolute $ markers do NOT pin a reference against inserts/deletes —
 * they only matter for copy/fill), references into a deleted region become
 * #REF!, and ranges that partially overlap a deleted region shrink.
 *
 * Handled: plain refs (B2), absolute markers ($B$2), ranges (B2:D4), sheet
 * prefixes (Sheet1!B2, 'My Sheet'!B2 — only rewritten when the prefix names
 * the sheet the structural op targets), quoted string literals (skipped).
 * Function names like LOG10 are protected by boundary checks.
 */

export interface ShiftSpec {
  readonly axis: 'row' | 'column'
  /** 0-based first affected index */
  readonly start: number
  /** positive for inserts, negative for deletes */
  readonly delta: number
}

export function shiftSpecForOp(op: StructuralOperation): ShiftSpec | null {
  switch (op.op) {
    case 'insert_rows':
      return { axis: 'row', start: op.row - 1, delta: op.count }
    case 'delete_rows':
      return { axis: 'row', start: op.row - 1, delta: -op.count }
    case 'insert_cols':
      return { axis: 'column', start: columnIndex(op.column), delta: op.count }
    case 'delete_cols':
      return { axis: 'column', start: columnIndex(op.column), delta: -op.count }
    case 'add_sheet':
    case 'delete_sheet':
    case 'duplicate_sheet':
    case 'set_sheet_hidden':
    case 'move_sheet':
      return null
  }
}

/** index after the shift, or null when it falls inside a deleted region */
export function shiftIndex(index: number, spec: ShiftSpec): number | null {
  if (index < spec.start) return index
  if (spec.delta > 0) return index + spec.delta
  if (index < spec.start - spec.delta) return null
  return index + spec.delta
}

interface RefPart {
  readonly colAbs: string
  readonly col: number
  readonly rowAbs: string
  readonly row: number
}

const OOXML_MAX_ROW_INDEX = 1_048_575
const OOXML_MAX_COLUMN_INDEX = 16_383
const FORMULA_GRID_ERROR = 'formula reference shift exceeds the OOXML grid'

function assertRefPartWithinGrid(part: RefPart): RefPart {
  if (
    !Number.isSafeInteger(part.row) ||
    part.row < 0 ||
    part.row > OOXML_MAX_ROW_INDEX ||
    !Number.isSafeInteger(part.col) ||
    part.col < 0 ||
    part.col > OOXML_MAX_COLUMN_INDEX
  ) {
    throw new Error(FORMULA_GRID_ERROR)
  }
  return part
}

function assertAxisIndexWithinGrid(index: number, axis: ShiftSpec['axis']): number {
  const maximum = axis === 'row' ? OOXML_MAX_ROW_INDEX : OOXML_MAX_COLUMN_INDEX
  if (!Number.isSafeInteger(index) || index < 0 || index > maximum) {
    throw new Error(FORMULA_GRID_ERROR)
  }
  return index
}

function formatRef(part: RefPart): string {
  return `${part.colAbs}${columnLabel(part.col)}${part.rowAbs}${part.row + 1}`
}

function shiftRefPart(part: RefPart, spec: ShiftSpec): RefPart | null {
  const value = spec.axis === 'row' ? part.row : part.col
  const shifted = shiftIndex(value, spec)
  if (shifted === null) return null
  return assertRefPartWithinGrid(
    spec.axis === 'row' ? { ...part, row: shifted } : { ...part, col: shifted },
  )
}

/** clamp a deleted endpoint so a partially-deleted range shrinks instead of erroring */
function clampRefPart(part: RefPart, spec: ShiftSpec, side: 'start' | 'end'): RefPart {
  const clamped = side === 'start' ? spec.start : spec.start - 1
  return assertRefPartWithinGrid(
    spec.axis === 'row' ? { ...part, row: clamped } : { ...part, col: clamped },
  )
}

export interface FormulaShiftResult {
  readonly formula: string
  readonly changed: boolean
  readonly hasRefError: boolean
}

/**
 * @param formulaSheetMatchesOp true when the cell holding this formula lives
 *        on the sheet the structural op targets (bare refs are rewritten)
 * @param opSheetName name of the op's target sheet (matches explicit prefixes)
 */
export function shiftFormulaRefs(
  formula: string,
  op: StructuralOperation,
  formulaSheetMatchesOp: boolean,
  opSheetName: string,
): FormulaShiftResult {
  const spec = shiftSpecForOp(op)
  if (!spec) return { formula, changed: false, hasRefError: false }

  let changed = false
  let hasRefError = false

  const rewritten = transformFormulaCode(formula, (segment) =>
    segment.replace(
      FORMULA_REFERENCE_PATTERN,
      (match, lead: string, qualifier: string | undefined, token: string) => {
        if (
          qualifier === undefined
            ? !formulaSheetMatchesOp
            : !qualifierMatches(qualifier, opSheetName)
        ) {
          return match
        }
        if (qualifier !== undefined) {
          const parsed = parseFormulaQualifier(qualifier)
          if (parsed.external || parsed.endpoints.length !== 1) return match
        }
        const shifted = shiftReferenceToken(token, spec)
        if (shifted.hasRefError) hasRefError = true
        if (shifted.token === token) return match
        changed = true
        return `${lead}${qualifier === undefined ? '' : `${qualifier}!`}${shifted.token}`
      },
    ),
  )

  return { formula: rewritten, changed, hasRefError }
}

function shiftReferenceToken(
  token: string,
  spec: ShiftSpec,
): { readonly token: string; readonly hasRefError: boolean } {
  const cells = /^(\$?)([A-Z]{1,3})(\$?)([0-9]+)(?::(\$?)([A-Z]{1,3})(\$?)([0-9]+))?$/i.exec(token)
  if (cells) {
    const first: RefPart = {
      colAbs: cells[1]!,
      col: columnIndex(cells[2]!.toUpperCase()),
      rowAbs: cells[3]!,
      row: Number(cells[4]) - 1,
    }
    const second =
      cells[6] === undefined
        ? undefined
        : {
            colAbs: cells[5]!,
            col: columnIndex(cells[6].toUpperCase()),
            rowAbs: cells[7]!,
            row: Number(cells[8]) - 1,
          }
    let shiftedFirst = shiftRefPart(first, spec)
    if (!second) {
      if (!shiftedFirst) return { token: '#REF!', hasRefError: true }
      const next = formatRef(shiftedFirst)
      return { token: next === formatRef(first) ? token : next, hasRefError: false }
    }
    let shiftedSecond = shiftRefPart(second, spec)
    if (!shiftedFirst && !shiftedSecond) return { token: '#REF!', hasRefError: true }
    if (!shiftedFirst) shiftedFirst = clampRefPart(first, spec, 'start')
    if (!shiftedSecond) shiftedSecond = clampRefPart(second, spec, 'end')
    const next = `${formatRef(shiftedFirst)}:${formatRef(shiftedSecond)}`
    const original = `${formatRef(first)}:${formatRef(second)}`
    return { token: next === original ? token : next, hasRefError: false }
  }

  const columns = /^(\$?)([A-Z]{1,3}):(\$?)([A-Z]{1,3})$/i.exec(token)
  if (columns) {
    if (spec.axis === 'row') return { token, hasRefError: false }
    const first = columnIndex(columns[2]!.toUpperCase())
    const second = columnIndex(columns[4]!.toUpperCase())
    const moved = shiftAxisRange(first, second, spec)
    if (!moved) return { token: '#REF!', hasRefError: true }
    if (moved.start === first && moved.end === second) return { token, hasRefError: false }
    return {
      token: `${columns[1]}${columnLabel(moved.start)}:${columns[3]}${columnLabel(moved.end)}`,
      hasRefError: false,
    }
  }

  const rows = /^(\$?)([0-9]+):(\$?)([0-9]+)$/.exec(token)
  if (rows) {
    if (spec.axis === 'column') return { token, hasRefError: false }
    const first = Number(rows[2]) - 1
    const second = Number(rows[4]) - 1
    const moved = shiftAxisRange(first, second, spec)
    if (!moved) return { token: '#REF!', hasRefError: true }
    if (moved.start === first && moved.end === second) return { token, hasRefError: false }
    return {
      token: `${rows[1]}${moved.start + 1}:${rows[3]}${moved.end + 1}`,
      hasRefError: false,
    }
  }
  return { token, hasRefError: false }
}

function shiftAxisRange(
  first: number,
  second: number,
  spec: ShiftSpec,
): { readonly start: number; readonly end: number } | null {
  let start = shiftIndex(first, spec)
  let end = shiftIndex(second, spec)
  if (start === null && end === null) return null
  if (start === null) start = spec.start
  if (end === null) end = spec.start - 1
  return {
    start: assertAxisIndexWithinGrid(start, spec.axis),
    end: assertAxisIndexWithinGrid(end, spec.axis),
  }
}
