import { describe, expect, it } from 'vitest'
import {
  CATA_CHART_TYPE_ENTRIES,
  parseCataChartType,
} from '../src/domain/cata-chart-types'
import { buildCataChartXml } from '../src/gateway/xlsx-chart-build'
import { parseNamespacedXml } from '../src/gateway/ooxml-package-xml'

const CHART_NS = 'http://schemas.openxmlformats.org/drawingml/2006/chart'

function localNames(xml: string): string[] {
  const root = parseNamespacedXml(xml, 'xl/charts/chart1.xml')
  const names: string[] = []
  const pending = [root]
  while (pending.length > 0) {
    const element = pending.shift()!
    if (element.namespaceUri === CHART_NS) names.push(element.localName)
    pending.unshift(...element.children)
  }
  return names
}

function series(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    name: `系列 ${index + 1}`,
    categories: ['一月', '二月'],
    values: [index + 1, index + 2],
    categoriesRef: "'数据'!$A$2:$A$3",
    valuesRef: `'数据'!$${String.fromCharCode(66 + index)}$2:$${String.fromCharCode(66 + index)}$3`,
  }))
}

function seriesCount(name: string): number {
  const descriptor = parseCataChartType(name)
  if (descriptor.stockSeriesCount !== undefined) return descriptor.stockSeriesCount
  if (descriptor.family === 'combo') return 2
  return 1
}

function seriesFor(name: string) {
  const descriptor = parseCataChartType(name)
  return series(seriesCount(name)).map((entry) => ({
    ...entry,
    ...(descriptor.family === 'scatter' || descriptor.family === 'bubble'
      ? { categories: ['1', '2'] }
      : {}),
    ...(descriptor.family === 'bubble'
      ? { bubbleSizes: [5, 6], bubbleSizeRef: "'数据'!$C$2:$C$3" }
      : {}),
  }))
}

function expectedPlot(name: string): string {
  const descriptor = parseCataChartType(name)
  if (descriptor.family === 'bar') return descriptor.dimension === '3d' ? 'bar3DChart' : 'barChart'
  if (descriptor.family === 'line')
    return descriptor.dimension === '3d' ? 'line3DChart' : 'lineChart'
  if (descriptor.family === 'area')
    return descriptor.dimension === '3d' ? 'area3DChart' : 'areaChart'
  if (descriptor.family === 'pie') {
    if (descriptor.split !== undefined) return 'ofPieChart'
    return descriptor.dimension === '3d' ? 'pie3DChart' : 'pieChart'
  }
  return {
    bubble: 'bubbleChart',
    combo: 'barChart',
    doughnut: 'doughnutChart',
    radar: 'radarChart',
    scatter: 'scatterChart',
    stock: 'stockChart',
    wordCloud: 'extLst',
  }[descriptor.family]
}

describe('Cata ChartML builder', () => {
  it('emits a distinct declared topology for every allowed .260 type', () => {
    const supported = CATA_CHART_TYPE_ENTRIES.filter((entry) => entry.supported)
    expect(supported).toHaveLength(40)
    for (const entry of supported) {
      const xml = buildCataChartXml({
        type: entry.name,
        title: `图表 <${entry.name}>`,
        series: seriesFor(entry.name),
      })
      const names = localNames(xml)
      expect(names, entry.name).toContain(expectedPlot(entry.name))
      expect(xml, entry.name).toContain(`cata:type="${entry.name}"`)
      expect(xml, entry.name).toContain('图表 &lt;')
    }
  })

  it('writes family-specific grouping, direction, marker, smoothing, and split flags', () => {
    expect(
      buildCataChartXml({ type: 'percentStackedBar', title: '', series: series(1) }),
    ).toContain('<c:barDir val="bar"/><c:grouping val="percentStacked"/>')
    expect(buildCataChartXml({ type: 'markerLine', title: '', series: series(1) })).toContain(
      '<c:marker val="1"/>',
    )
    expect(
      buildCataChartXml({
        type: 'smoothLineScatter',
        title: '',
        series: seriesFor('smoothLineScatter'),
      }),
    ).toContain('<c:scatterStyle val="smooth"/>')
    expect(buildCataChartXml({ type: 'filledRadar', title: '', series: series(1) })).toContain(
      '<c:radarStyle val="filled"/>',
    )
    expect(buildCataChartXml({ type: 'barOfPie', title: '', series: series(1) })).toContain(
      '<c:ofPieType val="bar"/>',
    )
  })

  it('writes source formulas and all three bubble caches together', () => {
    const xml = buildCataChartXml({
      type: 'bubble',
      title: '气泡',
      series: [
        {
          ...series(1)[0]!,
          categories: ['1', '2'],
          bubbleSizes: [5, 6],
          bubbleSizeRef: "'数据'!$C$2:$C$3",
        },
      ],
    })
    expect(xml).toContain('<c:xVal><c:numRef>')
    expect(xml).toContain('<c:yVal><c:numRef>')
    expect(xml).toContain('<c:bubbleSize><c:numRef>')
    expect(xml).toContain("<c:f>'数据'!$C$2:$C$3</c:f>")
    expect(xml).toContain('<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="2"/>')
  })

  it('writes combo plots on the requested primary or secondary topology', () => {
    const primary = buildCataChartXml({
      type: 'clusteredColumnAndLineCombo',
      title: '',
      series: series(2),
    })
    const secondary = buildCataChartXml({
      type: 'clusteredColumnAndLineOnSecondaryAxisCombo',
      title: '',
      series: series(2),
    })
    expect(primary).toContain('<c:barChart>')
    expect(primary).toContain('<c:lineChart>')
    expect(primary.match(/<c:valAx>/g)).toHaveLength(1)
    expect(secondary.match(/<c:valAx>/g)).toHaveLength(2)
    expect(secondary).toContain('<c:axPos val="r"/>')
  })

  it('writes presence-aware chart, plot, legend, axis, labels, series, and point options', () => {
    const xml = buildCataChartXml({
      type: 'clusteredColumn',
      title: 'Fallback',
      series: [{ ...series(1)[0]!, color: '#112233' }],
      options: {
        chartSpace: {
          fill: '#FFFFFF',
          border: { color: '#445566', width: 2 },
          roundedCorners: false,
          style: 12,
        },
        plotArea: { fill: '#EEEEEE' },
        title: { visible: true, text: '选项标题', overlay: true },
        legend: { visible: true, position: 'left', overlay: true },
        xAxis: { title: { text: '月份' }, visible: false },
        yAxis: { title: { text: '金额' }, gridlines: true, scale: { min: 0, max: 100 } },
        dataLabel: { visible: true, showValue: true, position: 'outsideEnd' },
        series: [
          {
            color: '#112233',
            dataPoints: [{ index: 1, color: '#ABCDEF' }],
            trendlines: [{ type: 'linear', dispEq: true }],
          },
        ],
      },
    })
    expect(xml).toContain('<c:style val="12"/>')
    expect(xml).toContain('<c:roundedCorners val="0"/>')
    expect(xml).toContain('<a:srgbClr val="FFFFFF"/>')
    expect(xml).toContain('<a:t>选项标题</a:t>')
    expect(xml).toContain('<c:legendPos val="l"/>')
    expect(xml).toContain('<c:overlay val="1"/>')
    expect(xml).toContain('<c:delete val="1"/>')
    expect(xml).toContain('<c:max val="100"/><c:min val="0"/>')
    expect(xml).toContain('<c:showVal val="1"/>')
    expect(xml).toContain('<c:dPt><c:idx val="1"/>')
    expect(xml).toContain('<c:trendline><c:trendlineType val="linear"/>')
  })
})
