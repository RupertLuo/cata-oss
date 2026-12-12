import { describe, expect, it } from 'vitest'
import { resolveRelTarget } from '../src/gateway/xlsx-drawing-add'

describe('OOXML package relationship targets', () => {
  it.each([
    ['xl/worksheets/sheet1.xml', '../drawings/drawing1.xml', '/xl/drawings/drawing1.xml'],
    ['xl/drawings/drawing1.xml', '../charts/chart1.xml', '/xl/charts/chart1.xml'],
    ['xl/drawings/drawing1.xml', '../media/image1.png', '/xl/media/image1.png'],
  ])('resolves relative and package-root targets identically from %s', (owner, relative, absolute) => {
    expect(resolveRelTarget(owner, absolute)).toBe(absolute.slice(1))
    expect(resolveRelTarget(owner, relative)).toBe(resolveRelTarget(owner, absolute))
  })

  it.each([
    '', '/', '//server/share/chart.xml', 'https://example.com/chart.xml',
    '/https://example.com/chart.xml', 'file:///tmp/chart.xml', 'C:/chart.xml',
    '/C:/chart.xml', '\\server\\chart.xml', '/xl\\charts\\chart.xml',
    '../../../../outside.xml', '/../outside.xml', '/xl/../../outside.xml',
    '/xl/charts/chart.xml?data=1', '/xl/charts/chart.xml#fragment',
  ])('rejects a non-package or escaping target: %s', (target) => {
    expect(() => resolveRelTarget('xl/worksheets/sheet1.xml', target)).toThrow('unsafe drawing relationship target')
  })
})
