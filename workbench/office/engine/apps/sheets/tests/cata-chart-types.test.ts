import { describe, expect, it } from 'vitest'
import {
  EMU_PER_PIXEL,
  emuToPixels,
  parseCataChartType,
  pixelsToEmu,
  REJECTED_CATA_CHART_TYPES,
  CATA_CHART_TYPE_ENTRIES,
  cataChartTypeName,
} from '../src/domain/cata-chart-types'

const documentedNames = [
  'area',
  'area3D',
  'line',
  'line3D',
  'highLowCloseStock',
  'radar',
  'scatter',
  'pie',
  'pie3D',
  'doughnut',
  'clusteredBar',
  'clusteredBar3D',
  'clusteredColumn',
  'clusteredColumn3D',
  'pieOfPie',
  'surface',
  'surface3D',
  'bubble',
  'customCombo',
  'boxWhisker',
  'column3D',
  'funnel',
  'paretoLine',
  'regionMap',
  'sunburst',
  'treemap',
  'waterfall',
  'wordCloud',
  'stackedBar',
  'percentStackedBar',
  'stackedBar3D',
  'percentStackedBar3D',
  'stackedColumn',
  'percentStackedColumn',
  'stackedColumn3D',
  'percentStackedColumn3D',
  'stackedLine',
  'percentStackedLine',
  'markerLine',
  'stackedMarkerLine',
  'percentStackedMarkerLine',
  'stackedArea',
  'percentStackedArea',
  'stackedArea3D',
  'percentStackedArea3D',
  'barOfPie',
  'histogram',
  'smoothLineAndMarkerScatter',
  'smoothLineScatter',
  'straightLineAndMarkerScatter',
  'straightLineScatter',
  'bubble3D',
  'openHighLowCloseStock',
  'volumeHighLowCloseStock',
  'volumeOpenHighLowCloseStock',
  'wireframeSurface',
  'wireframeSurface3D',
  'markerRadar',
  'filledRadar',
  'clusteredColumnAndLineCombo',
  'clusteredColumnAndLineOnSecondaryAxisCombo',
  'stackedAreaAndClusteredColumnCombo',
] as const

const rejectedNames = [
  'clusteredBar3D',
  'surface',
  'surface3D',
  'boxWhisker',
  'column3D',
  'funnel',
  'paretoLine',
  'regionMap',
  'sunburst',
  'treemap',
  'waterfall',
  'stackedBar3D',
  'percentStackedBar3D',
  'stackedColumn3D',
  'percentStackedColumn3D',
  'stackedArea3D',
  'percentStackedArea3D',
  'histogram',
  'bubble3D',
  'wireframeSurface',
  'wireframeSurface3D',
  'stackedAreaAndClusteredColumnCombo',
] as const

describe('Cata chart type mapping', () => {
  it('locks all 62 documented names and numeric enum values without collisions', () => {
    expect(CATA_CHART_TYPE_ENTRIES.map((entry) => entry.name)).toEqual(documentedNames)
    expect(CATA_CHART_TYPE_ENTRIES.map((entry) => entry.id)).toEqual(
      Array.from({ length: 62 }, (_, index) => index + 1),
    )
    expect(new Set(CATA_CHART_TYPE_ENTRIES.map((entry) => entry.name)).size).toBe(62)
    expect(new Set(CATA_CHART_TYPE_ENTRIES.map((entry) => entry.id)).size).toBe(62)
  })

  it('locks the exact 22 types rejected by the frozen .260 description', () => {
    expect([...REJECTED_CATA_CHART_TYPES]).toEqual(rejectedNames)
  })

  it('round-trips every supported name and decimal string without degradation', () => {
    for (const entry of CATA_CHART_TYPE_ENTRIES) {
      if (!entry.supported) continue
      expect(parseCataChartType(entry.name)).toEqual(entry.descriptor)
      expect(parseCataChartType(String(entry.id))).toEqual(entry.descriptor)
      expect(cataChartTypeName(entry.descriptor)).toBe(entry.name)
    }
  })

  it('retains representative family-specific topology', () => {
    expect(parseCataChartType('clusteredColumn3D')).toMatchObject({
      name: 'clusteredColumn3D',
      family: 'bar',
      barDirection: 'column',
      grouping: 'clustered',
      dimension: '3d',
    })
    expect(parseCataChartType('smoothLineAndMarkerScatter')).toMatchObject({
      family: 'scatter',
      markers: true,
      smooth: true,
      columnsPerSeries: 2,
    })
    expect(parseCataChartType('volumeOpenHighLowCloseStock')).toMatchObject({
      family: 'stock',
      stockSeriesCount: 5,
    })
    expect(parseCataChartType('clusteredColumnAndLineOnSecondaryAxisCombo')).toMatchObject({
      family: 'combo',
      secondaryAxis: true,
    })
    expect(parseCataChartType('pieOfPie')).toMatchObject({
      family: 'pie',
      split: 'pie',
      singleSeries: true,
    })
  })

  it('does not accept a descriptor whose derived topology was corrupted', () => {
    const descriptor = parseCataChartType('clusteredColumn')
    expect(() => cataChartTypeName({ ...descriptor, family: 'pie' })).toThrow(
      'Chart descriptor does not match the Cata type table.',
    )
  })

  it.each(rejectedNames)('rejects unsupported type %s by name and numeric string', (name) => {
    const entry = CATA_CHART_TYPE_ENTRIES.find((candidate) => candidate.name === name)!
    expect(() => parseCataChartType(name)).toThrow(`Unsupported chart type: ${name}`)
    expect(() => parseCataChartType(String(entry.id))).toThrow(`Unsupported chart type: ${name}`)
  })

  it.each(['', '0', '63', '01', 'LINE', 'notAChart'])('rejects unknown type %s', (value) => {
    expect(() => parseCataChartType(value)).toThrow(
      `Unknown chart type: ${value}. Use an exact advertised name; for a standard vertical column chart use clusteredColumn.`,
    )
  })

  it('converts pixels to EMUs exactly and rejects unsafe dimensions', () => {
    expect(EMU_PER_PIXEL).toBe(9_525)
    expect(pixelsToEmu(0)).toBe(0)
    expect(pixelsToEmu(480)).toBe(4_572_000)
    expect(emuToPixels(0)).toBe(0)
    expect(emuToPixels(4_572_000)).toBe(480)
    expect(emuToPixels(14_288)).toBe(2)
    expect(() => pixelsToEmu(-1)).toThrow('Pixel value must be a non-negative safe integer.')
    expect(() => pixelsToEmu(Number.MAX_SAFE_INTEGER)).toThrow(
      'Pixel value exceeds the safe OOXML extent.',
    )
    expect(() => emuToPixels(-1)).toThrow('EMU value must be a non-negative safe integer.')
  })
})
