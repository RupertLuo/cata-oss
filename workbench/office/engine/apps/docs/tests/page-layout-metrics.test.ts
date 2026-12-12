import { describe, expect, it } from 'vitest'
import {
  canvasPageBoundaries,
  pageLayoutMetrics,
  type PageSlice,
  type SectionGeom,
} from '../src/renderer/pagination'

const GEOM: SectionGeom = { contentHeight: 800, forceBreak: false }

describe('pageLayoutMetrics', () => {
  it('reports the used and remaining body height for a single-column page', () => {
    expect(pageLayoutMetrics({ start: 100, end: 625, section: 0 }, GEOM)).toEqual({
      contentHeight: 800,
      usedBodyHeight: 525,
      remainingBodyHeight: 275,
    })
  })

  it('includes a repeated table header in single-column usage', () => {
    const slice: PageSlice = {
      start: 100,
      end: 625,
      section: 0,
      repeatHeader: { top: 20, height: 45 },
    }

    expect(pageLayoutMetrics(slice, GEOM)).toEqual({
      contentHeight: 800,
      usedBodyHeight: 570,
      remainingBodyHeight: 230,
    })
  })

  it('uses the furthest column bottom instead of summing column usage', () => {
    const slice: PageSlice = {
      start: 0,
      end: 350,
      section: 0,
      regions: [
        {
          top: 120,
          height: 300,
          section: 0,
          columns: [
            { start: 0, end: 100 },
            { start: 100, end: 350 },
          ],
        },
      ],
    }

    expect(pageLayoutMetrics(slice, GEOM)).toEqual({
      contentHeight: 800,
      usedBodyHeight: 370,
      remainingBodyHeight: 430,
    })
  })

  it('reports an empty parity page as entirely unused', () => {
    expect(pageLayoutMetrics({ start: 500, end: 500, section: 0 }, GEOM)).toEqual({
      contentHeight: 800,
      usedBodyHeight: 0,
      remainingBodyHeight: 800,
    })
  })

  it('preserves fractional measurements and clamps oversized usage to body height', () => {
    const geom: SectionGeom = { contentHeight: 600.5, forceBreak: false }

    expect(pageLayoutMetrics({ start: 10, end: 135.25, section: 0 }, geom)).toEqual({
      contentHeight: 600.5,
      usedBodyHeight: 125.25,
      remainingBodyHeight: 475.25,
    })
    expect(
      pageLayoutMetrics(
        { start: 10, end: 900.75, section: 0, repeatHeader: { top: 0, height: 20 } },
        geom,
      ),
    ).toEqual({
      contentHeight: 600.5,
      usedBodyHeight: 600.5,
      remainingBodyHeight: 0,
    })
  })
})

describe('canvasPageBoundaries', () => {
  it('groups a parity blank between content pages into one DOM anchor', () => {
    const slices: PageSlice[] = [
      { start: 0, end: 500, section: 0 },
      { start: 500, end: 500, section: 0 },
      { start: 500, end: 900, section: 1 },
    ]

    expect(canvasPageBoundaries(slices)).toEqual([
      { previousIndex: 0, nextIndex: 2, blankPageIndexes: [1], anchor: 500 },
    ])
  })

  it('returns one direct boundary for two ordinary pages', () => {
    expect(
      canvasPageBoundaries([
        { start: 0, end: 500, section: 0 },
        { start: 500, end: 900, section: 0 },
      ]),
    ).toEqual([{ previousIndex: 0, nextIndex: 1, blankPageIndexes: [], anchor: 500 }])
  })

  it('does not read past a trailing empty slice or a missing next page', () => {
    expect(
      canvasPageBoundaries([
        { start: 0, end: 500, section: 0 },
        { start: 500, end: 500, section: 0 },
      ]),
    ).toEqual([{ previousIndex: 0, nextIndex: 1, blankPageIndexes: [], anchor: 500 }])
    expect(canvasPageBoundaries([])).toEqual([])
    expect(canvasPageBoundaries([{ start: 0, end: 0, section: 0 }])).toEqual([])
  })
})
