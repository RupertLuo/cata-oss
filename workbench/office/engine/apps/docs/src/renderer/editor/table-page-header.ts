function stripInteractiveIdentity(root: HTMLElement): void {
  root.removeAttribute('id')
  for (const element of root.querySelectorAll<HTMLElement>('[id]')) element.removeAttribute('id')
  root.contentEditable = 'false'
  for (const element of root.querySelectorAll<HTMLElement>('[contenteditable]')) {
    element.contentEditable = 'false'
  }
  root.setAttribute('aria-hidden', 'true')
  root.tabIndex = -1
  for (const element of root.querySelectorAll<HTMLElement>(
    '[tabindex],a[href],button,input,select,textarea',
  )) {
    element.tabIndex = -1
  }
}

function measuredColumns(table: HTMLTableElement, rows: HTMLTableRowElement[]): HTMLElement {
  const group = document.createElement('colgroup')
  const tableRect = table.getBoundingClientRect()
  const scale =
    table.offsetWidth > 0 && tableRect.width > 0 ? tableRect.width / table.offsetWidth : 1
  const candidates = new Map<number, { precise: number[]; spanning: number[] }>()
  const occupiedUntilRow: number[] = []
  const rowGroupCounts = new Map<Element | null, number>()
  for (const row of rows) {
    rowGroupCounts.set(row.parentElement, (rowGroupCounts.get(row.parentElement) ?? 0) + 1)
  }
  let columnCount = 0
  const addCandidate = (index: number, position: number, spanning: boolean) => {
    const boundary = candidates.get(index) ?? { precise: [], spanning: [] }
    boundary[spanning ? 'spanning' : 'precise'].push(position)
    candidates.set(index, boundary)
  }
  let currentRowGroup: Element | null = null
  let rowGroupIndex = -1
  for (const row of rows) {
    if (row.parentElement !== currentRowGroup) {
      currentRowGroup = row.parentElement
      rowGroupIndex = 0
      occupiedUntilRow.length = 0
    } else {
      rowGroupIndex += 1
    }
    let columnIndex = 0
    for (const cell of Array.from(row.cells)) {
      const span = Math.max(1, cell.colSpan)
      while (true) {
        while ((occupiedUntilRow[columnIndex] ?? 0) > rowGroupIndex) columnIndex += 1
        let occupiedSlot = -1
        for (let index = columnIndex; index < columnIndex + span; index += 1) {
          if ((occupiedUntilRow[index] ?? 0) > rowGroupIndex) {
            occupiedSlot = index
            break
          }
        }
        if (occupiedSlot < 0) break
        columnIndex = occupiedSlot + 1
      }
      const cellRect = cell.getBoundingClientRect()
      addCandidate(columnIndex, (cellRect.left - tableRect.left) / scale, span > 1)
      addCandidate(columnIndex + span, (cellRect.right - tableRect.left) / scale, span > 1)
      const rowsRemaining = Math.max(1, (rowGroupCounts.get(currentRowGroup) ?? 1) - rowGroupIndex)
      const rowSpan =
        cell.rowSpan === 0 ? rowsRemaining : Math.min(Math.max(1, cell.rowSpan), rowsRemaining)
      if (rowSpan > 1) {
        for (let index = columnIndex; index < columnIndex + span; index += 1) {
          occupiedUntilRow[index] = Math.max(occupiedUntilRow[index] ?? 0, rowGroupIndex + rowSpan)
        }
      }
      columnIndex += span
      columnCount = Math.max(columnCount, columnIndex, occupiedUntilRow.length)
    }
  }
  const positions: Array<number | undefined> = Array.from(
    { length: columnCount + 1 },
    (_, index) => {
      const boundary = candidates.get(index)
      const values = boundary?.precise.length ? boundary.precise : boundary?.spanning
      if (!values || values.length === 0) return undefined
      const ordered = [...values].sort((a, b) => a - b)
      return ordered[Math.floor(ordered.length / 2)]
    },
  )
  positions[0] = 0
  positions[columnCount] = table.offsetWidth || tableRect.width / scale
  let knownIndex = 0
  while (knownIndex < columnCount) {
    let nextKnown = knownIndex + 1
    while (nextKnown <= columnCount && positions[nextKnown] === undefined) nextKnown += 1
    const start = positions[knownIndex] ?? 0
    const end = positions[nextKnown] ?? start
    const steps = nextKnown - knownIndex
    for (let index = knownIndex + 1; index < nextKnown; index += 1) {
      positions[index] = start + ((end - start) * (index - knownIndex)) / steps
    }
    knownIndex = nextKnown
  }
  for (let index = 0; index < columnCount; index += 1) {
    const column = document.createElement('col')
    const width = Math.max(0, (positions[index + 1] ?? 0) - (positions[index] ?? 0))
    if (width > 0) column.style.width = `${width}px`
    group.appendChild(column)
  }
  return group
}

/** Build a read-only visual repeat of the source table's consecutive leading header rows. */
export function cloneLeadingTableHeaders(
  table: HTMLTableElement,
  headerRowCount: number,
): HTMLTableElement | undefined {
  const realRows = Array.from(table.rows).filter((row) => !row.classList.contains('page-gap'))
  if (headerRowCount <= 0 || realRows.length < headerRowCount) return undefined
  const sourceRows = realRows.slice(0, headerRowCount)
  const clone = table.cloneNode(false) as HTMLTableElement
  const sourceGroups = Array.from(table.children).filter(
    (child): child is HTMLTableColElement => child.tagName === 'COLGROUP',
  )
  if (sourceGroups.length > 0) {
    for (const group of sourceGroups) clone.appendChild(group.cloneNode(true))
  } else {
    clone.appendChild(measuredColumns(table, realRows))
  }

  let previousSection: Element | null = null
  let targetSection: HTMLTableSectionElement | null = null
  let targetSectionRowIndex = -1
  const targetSectionRowCounts = new Map<Element | null, number>()
  for (const row of sourceRows) {
    targetSectionRowCounts.set(
      row.parentElement,
      (targetSectionRowCounts.get(row.parentElement) ?? 0) + 1,
    )
  }
  for (const row of sourceRows) {
    if (row.parentElement !== previousSection) {
      previousSection = row.parentElement
      targetSectionRowIndex = 0
      targetSection = document.createElement(
        previousSection?.tagName === 'THEAD'
          ? 'thead'
          : previousSection?.tagName === 'TFOOT'
            ? 'tfoot'
            : 'tbody',
      )
      clone.appendChild(targetSection)
    } else {
      targetSectionRowIndex += 1
    }
    const clonedRow = row.cloneNode(true) as HTMLTableRowElement
    const remainingHeaderRows =
      (targetSectionRowCounts.get(row.parentElement) ?? 1) - targetSectionRowIndex
    for (const [cellIndex, sourceCell] of Array.from(row.cells).entries()) {
      if (sourceCell.rowSpan === 0 || sourceCell.rowSpan > remainingHeaderRows) {
        clonedRow.cells[cellIndex].rowSpan = remainingHeaderRows
      }
    }
    targetSection!.appendChild(clonedRow)
  }
  stripInteractiveIdentity(clone)
  return clone
}

export function continuationTableHeader(
  table: HTMLTableElement,
  repeatHeader: { top: number; height: number } | undefined,
  rowFlags: Array<{ isHeader: boolean; cantSplit: boolean }>,
): { tableHeader: HTMLTableElement; tableHeaderKey: string } | undefined {
  if (!repeatHeader || repeatHeader.height <= 0) return undefined
  let headerRowCount = 0
  for (const flag of rowFlags) {
    if (!flag.isHeader) break
    headerRowCount += 1
  }
  const tableHeader = cloneLeadingTableHeaders(table, headerRowCount)
  if (!tableHeader) return undefined
  tableHeader.style.height = `${repeatHeader.height}px`
  return {
    tableHeader,
    tableHeaderKey: `${headerRowCount}:${repeatHeader.top}:${repeatHeader.height}`,
  }
}
