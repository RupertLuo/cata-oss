import { expect, it } from 'vitest'
import { readingLayout, READING_CANVAS_EDGE, READING_CANVAS_PIXELS } from '../src/renderer/reading-layout'

it('fits a narrow viewport while preserving manual zoom through resizes', () => {
  expect(readingLayout(1280, 720, { w: 419, h: 500 }, null, 2).width).toBeCloseTo(387)
  for (const w of [300, 419, 1200]) {
    const result = readingLayout(1280, 720, { w, h: 500 }, 1, 2)
    expect(result.width).toBe(1280)
    expect(result.zoom).toBe(1)
  }
})

it('bounds backing pixels and edges at high zoom, extreme aspect ratios and Retina scale', () => {
  for (const [w, h] of [[1280, 720], [720, 1280], [100000, 100], [100, 100000]]) {
    for (const dpr of [1, 2, 4]) {
      const result = readingLayout(w!, h!, { w: 419, h: 500 }, 3, dpr)
      const pixelsW = result.rasterWidth * dpr, pixelsH = result.rasterWidth / w! * h! * dpr
      expect(pixelsW * pixelsH).toBeLessThanOrEqual(READING_CANVAS_PIXELS + 0.01)
      expect(Math.max(pixelsW, pixelsH)).toBeLessThanOrEqual(READING_CANVAS_EDGE + 0.01)
      expect(result.rasterWidth * result.cssScale).toBeCloseTo(w! * 3)
    }
  }
})
