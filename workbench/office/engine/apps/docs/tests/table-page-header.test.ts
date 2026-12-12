import { describe, expect, it } from 'vitest'
import {
  cloneLeadingTableHeaders,
  continuationTableHeader,
} from '../src/renderer/editor/table-page-header'

function tableWithRows(labels: string[]): HTMLTableElement {
  const table = document.createElement('table')
  table.className = 'doc-table'
  const body = table.appendChild(document.createElement('tbody'))
  labels.forEach((label, index) => {
    const row = body.insertRow()
    row.id = `row-${index}`
    const cell = row.insertCell()
    cell.id = `cell-${index}`
    const text = document.createElement('span')
    text.id = `text-${index}`
    text.textContent = label
    cell.appendChild(text)
  })
  return table
}

describe('cloneLeadingTableHeaders', () => {
  it('clones only the requested consecutive leading rows as an inert accessibility-hidden table', () => {
    const table = tableWithRows(['Header A', 'Header B', 'C13–C16 continuation'])
    const colgroup = document.createElement('colgroup')
    colgroup.id = 'source-grid'
    const col = document.createElement('col')
    col.id = 'source-column'
    col.style.width = '180px'
    colgroup.appendChild(col)
    table.insertBefore(colgroup, table.firstChild)

    const clone = cloneLeadingTableHeaders(table, 2)

    expect(clone).toBeDefined()
    expect(Array.from(clone!.rows, (row) => row.textContent)).toEqual(['Header A', 'Header B'])
    expect(clone!.textContent).not.toContain('C13–C16 continuation')
    expect(clone!.querySelectorAll('[id]')).toHaveLength(0)
    expect(clone!.contentEditable).toBe('false')
    expect(clone!.getAttribute('aria-hidden')).toBe('true')
    expect(clone!.tabIndex).toBe(-1)
    expect(clone!.querySelector('colgroup col')?.getAttribute('style')).toContain('width: 180px')
    expect(Array.from(table.rows, (row) => row.textContent)).toEqual([
      'Header A',
      'Header B',
      'C13–C16 continuation',
    ])
    expect(table.rows).toHaveLength(3)
  })

  it('returns undefined for zero or more header rows than the source actually contains', () => {
    const table = tableWithRows(['Header', 'Body'])

    expect(cloneLeadingTableHeaders(table, 0)).toBeUndefined()
    expect(cloneLeadingTableHeaders(table, 3)).toBeUndefined()
  })

  it('synthesizes a colgroup from zoom-corrected measured header-cell widths', () => {
    const table = document.createElement('table')
    const body = table.appendChild(document.createElement('tbody'))
    const row = body.insertRow()
    const spanning = row.insertCell()
    spanning.colSpan = 2
    spanning.textContent = 'Two columns'
    const final = row.insertCell()
    final.textContent = 'Third'
    Object.defineProperty(table, 'offsetWidth', { configurable: true, value: 180 })
    table.getBoundingClientRect = () => new DOMRect(0, 0, 90, 40)
    spanning.getBoundingClientRect = () => new DOMRect(0, 0, 60, 40)
    final.getBoundingClientRect = () => new DOMRect(60, 0, 30, 40)

    const clone = cloneLeadingTableHeaders(table, 1)

    const widths = Array.from(clone!.querySelectorAll<HTMLTableColElement>('col')).map(
      (column) => column.style.width,
    )
    expect(widths).toEqual(['60px', '60px', '60px'])
  })

  it('uses precise non-spanning row boundaries instead of equally splitting a merged header', () => {
    const table = document.createElement('table')
    const body = table.appendChild(document.createElement('tbody'))
    const header = body.insertRow()
    const merged = header.insertCell()
    merged.colSpan = 2
    merged.textContent = 'Merged heading'
    const detail = body.insertRow()
    const narrow = detail.insertCell()
    narrow.textContent = 'Narrow'
    const wide = detail.insertCell()
    wide.textContent = 'Wide'
    const gapRow = body.insertRow(1)
    gapRow.className = 'page-gap page-gap-table'
    gapRow.insertCell().colSpan = 1000
    Object.defineProperty(table, 'offsetWidth', { configurable: true, value: 280 })
    table.getBoundingClientRect = () => new DOMRect(0, 0, 140, 80)
    merged.getBoundingClientRect = () => new DOMRect(0, 0, 140, 20)
    narrow.getBoundingClientRect = () => new DOMRect(0, 20, 40, 20)
    wide.getBoundingClientRect = () => new DOMRect(40, 20, 100, 20)

    const clone = cloneLeadingTableHeaders(table, 1)

    expect(
      Array.from(clone!.querySelectorAll<HTMLTableColElement>('col'), (column) =>
        Number.parseFloat(column.style.width),
      ),
    ).toEqual([80, 200])
  })

  it('tracks rowSpan occupancy when later rows omit the vertically merged cell', () => {
    const table = document.createElement('table')
    const body = table.appendChild(document.createElement('tbody'))
    const first = body.insertRow()
    const vertical = first.insertCell()
    vertical.rowSpan = 3
    vertical.textContent = '80 wide, three rows tall'
    const second = body.insertRow()
    const secondOnly = second.insertCell()
    secondOnly.textContent = '200 wide'
    const third = body.insertRow()
    const thirdOnly = third.insertCell()
    thirdOnly.textContent = '200 wide continuation'
    Object.defineProperty(table, 'offsetWidth', { configurable: true, value: 280 })
    table.getBoundingClientRect = () => new DOMRect(0, 0, 140, 90)
    vertical.getBoundingClientRect = () => new DOMRect(0, 0, 40, 90)
    secondOnly.getBoundingClientRect = () => new DOMRect(40, 30, 100, 30)
    thirdOnly.getBoundingClientRect = () => new DOMRect(40, 60, 100, 30)

    const clone = cloneLeadingTableHeaders(table, 2)

    expect(
      Array.from(clone!.querySelectorAll<HTMLTableColElement>('col'), (column) =>
        Number.parseFloat(column.style.width),
      ),
    ).toEqual([80, 200])
    expect(clone!.querySelector<HTMLTableCellElement>('td')?.rowSpan).toBe(2)
    expect(vertical.rowSpan).toBe(3)
  })

  it('keeps rowSpan plus colSpan occupancy and interpolates only the hidden internal boundary', () => {
    const table = document.createElement('table')
    const body = table.appendChild(document.createElement('tbody'))
    const first = body.insertRow()
    const merged = first.insertCell()
    merged.rowSpan = 2
    merged.colSpan = 2
    merged.textContent = 'two by two merge'
    const second = body.insertRow()
    const trailing = second.insertCell()
    trailing.textContent = 'third column'
    Object.defineProperty(table, 'offsetWidth', { configurable: true, value: 280 })
    table.getBoundingClientRect = () => new DOMRect(0, 0, 140, 60)
    merged.getBoundingClientRect = () => new DOMRect(0, 0, 60, 60)
    trailing.getBoundingClientRect = () => new DOMRect(60, 30, 80, 30)

    const clone = cloneLeadingTableHeaders(table, 2)

    expect(
      Array.from(clone!.querySelectorAll<HTMLTableColElement>('col'), (column) =>
        Number.parseFloat(column.style.width),
      ),
    ).toEqual([60, 60, 160])
  })

  it.each([0, 3])(
    'resets rowSpan=%i occupancy between THEAD and TBODY row groups',
    (sourceRowSpan) => {
      const table = document.createElement('table')
      const head = table.createTHead()
      const heading = head.insertRow().insertCell()
      heading.rowSpan = sourceRowSpan
      heading.colSpan = 3
      heading.textContent = 'Three-column heading'
      const body = table.createTBody()
      const detail = body.insertRow()
      const narrow = detail.insertCell()
      const middle = detail.insertCell()
      const wide = detail.insertCell()
      Object.defineProperty(table, 'offsetWidth', { configurable: true, value: 280 })
      table.getBoundingClientRect = () => new DOMRect(0, 0, 140, 60)
      heading.getBoundingClientRect = () => new DOMRect(0, 0, 140, 30)
      narrow.getBoundingClientRect = () => new DOMRect(0, 30, 40, 30)
      middle.getBoundingClientRect = () => new DOMRect(40, 30, 50, 30)
      wide.getBoundingClientRect = () => new DOMRect(90, 30, 50, 30)

      const clone = cloneLeadingTableHeaders(table, 1)

      expect(
        Array.from(clone!.querySelectorAll<HTMLTableColElement>('col'), (column) =>
          Number.parseFloat(column.style.width),
        ),
      ).toEqual([80, 100, 100])
      expect(heading.rowSpan).toBe(sourceRowSpan)
    },
  )

  it('clamps cloned rowSpan to the remaining rows in its target header section', () => {
    const table = document.createElement('table')
    const head = table.createTHead()
    const heading = head.insertRow().insertCell()
    heading.rowSpan = 0
    heading.textContent = 'THEAD'
    const body = table.createTBody()
    body.insertRow().insertCell().textContent = 'TBODY header'
    const colgroup = document.createElement('colgroup')
    colgroup.appendChild(document.createElement('col'))
    table.insertBefore(colgroup, head)

    const clone = cloneLeadingTableHeaders(table, 2)

    expect(clone!.tHead!.rows[0].cells[0].rowSpan).toBe(1)
    expect(heading.rowSpan).toBe(0)
  })

  it('builds a continuation header from only consecutive leading XML header flags', () => {
    const table = tableWithRows(['Header A', 'Header B', 'Body', 'Later flagged row'])

    const result = continuationTableHeader(table, { top: 0, height: 45 }, [
      { isHeader: true, cantSplit: true },
      { isHeader: true, cantSplit: false },
      { isHeader: false, cantSplit: true },
      { isHeader: true, cantSplit: false },
    ])

    expect(Array.from(result!.tableHeader.rows, (row) => row.textContent)).toEqual([
      'Header A',
      'Header B',
    ])
    expect(result!.tableHeader.style.height).toBe('45px')
    expect(result!.tableHeaderKey).toBe('2:0:45')
  })

  it('does not clone on a first table page, after a non-header leading row, or with insufficient DOM rows', () => {
    const table = tableWithRows(['Body', 'Later flagged row'])
    const flags = [
      { isHeader: false, cantSplit: true },
      { isHeader: true, cantSplit: false },
    ]

    expect(continuationTableHeader(table, undefined, flags)).toBeUndefined()
    expect(continuationTableHeader(table, { top: 0, height: 40 }, flags)).toBeUndefined()
    expect(
      continuationTableHeader(table, { top: 0, height: 40 }, [
        { isHeader: true, cantSplit: false },
        { isHeader: true, cantSplit: false },
        { isHeader: true, cantSplit: false },
      ]),
    ).toBeUndefined()
  })
})
