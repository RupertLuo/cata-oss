// Adapted from HermesOffice-cn b08acf4e (Apache-2.0).
import type { TableCell } from './types'

/** boundary positions within TOL twips fuse into one grid line (rounding drift across generator-written rows) */
const GRID_SNAP_TOL = 20

/**
 * Repair grids whose rows do not all span the declared column count (legacy
 * generators emit gridSpan/tblGrid pairs that disagree with the cells' w:tcW).
 * Word lays each such row out from the cells' preferred widths, so the true
 * grid is the union of every row's tcW boundaries; without this, a cell mapped
 * onto a leftover sliver column collapses to one character per line.
 * Mutates the cells' colSpan and returns the rebuilt column widths, or
 * undefined when the grid is already consistent or a width is unresolvable.
 */
export function reconcileGridColumns(
  rows: TableCell[][],
  rowTcws: Array<Array<number | undefined>>,
  gridCols: number[] | undefined,
): number[] | undefined {
  const spanSums = rows.map((row) => row.reduce((sum, c) => sum + (c.colSpan ?? 1), 0))
  const colCount = gridCols?.length ?? Math.max(...spanSums)
  if (spanSums.every((sum) => sum === colCount)) return undefined
  const rowBounds: number[][] = []
  for (let r = 0; r < rows.length; r++) {
    const bounds: number[] = []
    let x = 0
    let pos = 0
    for (let c = 0; c < rows[r].length; c++) {
      const span = rows[r][c].colSpan ?? 1
      let w = rowTcws[r][c]
      if (!(w !== undefined && w > 0)) {
        w = gridCols?.slice(pos, pos + span).reduce((sum, v) => sum + v, 0)
      }
      if (!(w !== undefined && w > 0)) return undefined
      x += w
      bounds.push(x)
      pos += span
    }
    rowBounds.push(bounds)
  }
  const sorted = rowBounds.flat().sort((a, b) => a - b)
  const reps: number[] = []
  for (const b of sorted) {
    if (reps.length === 0 || b - reps[reps.length - 1] > GRID_SNAP_TOL) reps.push(b)
  }
  // Bound pathological preferred-width unions before mutating any cells.
  if (reps.length === 0 || reps.length > 96) return undefined
  const repIndex = (b: number) => {
    let lo = 0
    let hi = reps.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (reps[mid] <= b) lo = mid
      else hi = mid - 1
    }
    return reps[lo] <= b && b - reps[lo] <= GRID_SNAP_TOL ? lo : -1
  }
  const newSpans: number[][] = []
  for (const bounds of rowBounds) {
    const spans: number[] = []
    let prev = -1
    for (const b of bounds) {
      const idx = repIndex(b)
      if (idx <= prev) return undefined
      spans.push(idx - prev)
      prev = idx
    }
    newSpans.push(spans)
  }
  rows.forEach((row, r) =>
    row.forEach((cell, c) => {
      if (newSpans[r][c] > 1) cell.colSpan = newSpans[r][c]
      else delete cell.colSpan
    }),
  )
  return reps.map((v, i) => v - (i > 0 ? reps[i - 1] : 0))
}
