import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import { importSheetCharts } from '../src/gateway/xlsx-chart-import'
import { buildCataChartXml } from '../src/gateway/xlsx-chart-build'
import { readBasicWorkbook } from '../src/gateway/xlsx-gateway'
import { buildV1CompatibilityFixture } from './fixture-builder'

const worksheetPath = 'xl/worksheets/sheet1.xml'

function packageWith(drawing: string, chart: string) {
  const entries = new Map<string, string>([
    [
      'xl/worksheets/_rels/sheet1.xml.rels',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>' +
        '</Relationships>',
    ],
    ['xl/drawings/drawing1.xml', drawing],
    [
      'xl/drawings/_rels/drawing1.xml.rels',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
        '</Relationships>',
    ],
    ['xl/charts/chart1.xml', chart],
  ])
  return {
    has: async (path: string) => entries.has(path),
    readText: async (path: string) => {
      const value = entries.get(path)
      if (value === undefined) throw new Error(`missing ${path}`)
      return value
    },
    uncompressedSize: async (path: string) => entries.get(path)?.length,
  }
}

const drawing =
  '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
  'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
  '<xdr:oneCellAnchor><xdr:from><xdr:col>3</xdr:col><xdr:colOff>9525</xdr:colOff>' +
  '<xdr:row>4</xdr:row><xdr:rowOff>19050</xdr:rowOff></xdr:from>' +
  '<xdr:ext cx="4572000" cy="2743200"/><xdr:graphicFrame><xdr:nvGraphicFramePr>' +
  '<xdr:cNvPr id="7" name="销售图表一"/></xdr:nvGraphicFramePr>' +
  '<xdr:graphic><xdr:graphicData><c:chart r:id="rId3"/></xdr:graphicData></xdr:graphic>' +
  '</xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>'

const chart =
  '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart>' +
  '<c:title><c:tx><c:rich><a:p><a:r><a:t>季度收入</a:t></a:r></a:p></c:rich></c:tx></c:title>' +
  '<c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser>' +
  '<c:tx><c:strRef><c:f>Data!$B$1</c:f><c:strCache><c:pt idx="0"><c:v>收入</c:v></c:pt></c:strCache></c:strRef></c:tx>' +
  '<c:cat><c:strRef><c:f>Data!$A$2:$A$3</c:f><c:strCache>' +
  '<c:pt idx="0"><c:v>第一季</c:v></c:pt><c:pt idx="1"><c:v>第二季</c:v></c:pt>' +
  '</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>Data!$B$2:$B$3</c:f>' +
  '<c:numCache><c:pt idx="0"><c:v>12</c:v></c:pt><c:pt idx="1"><c:v>18</c:v></c:pt>' +
  '</c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea>' +
  '<c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>'

describe('headless XLSX chart import', () => {
  it('keeps a series title cell reference even when the producer omits its string cache', async () => {
    const withoutCache = chart.replace(/<c:strCache>[\s\S]*?<\/c:strCache>/, '')
    const [visual] = await importSheetCharts(packageWith(drawing, withoutCache), worksheetPath, 'sheet-1')
    expect(visual?.chart.series[0]).toMatchObject({ name: '', nameRef: 'Data!$B$1' })
    expect(visual?.chart.series[0]?.values).toEqual([12, 18])
    expect(visual?.anchor).toMatchObject({ kind: 'oneCell', widthEmu: 4_572_000, heightEmu: 2_743_200 })
  })

  it('imports the same chart from package-root relationships without rewriting source parts', async () => {
    const source = await buildV1CompatibilityFixture()
    const relative = await readBasicWorkbook(source)
    const zip = await JSZip.loadAsync(source)
    for (const path of ['xl/worksheets/_rels/sheet1.xml.rels', 'xl/drawings/_rels/drawing1.xml.rels']) {
      zip.file(path, (await zip.file(path)!.async('string')).replaceAll('Target="../', 'Target="/xl/'))
    }
    const absolute = await zip.generateAsync({ type: 'nodebuffer' })
    const frozen = Buffer.from(absolute)
    const imported = await readBasicWorkbook(absolute)
    expect(imported.snapshot.sheets[0]?.visuals).toEqual(relative.snapshot.sheets[0]?.visuals?.map((visual) => ({
      ...visual,
      persistence: { ...visual.persistence, relationshipTarget: '/xl/charts/chart1.xml' },
    })))
    expect(imported.snapshot.sheets[0]?.visuals).toHaveLength(1)
    expect(absolute).toEqual(frozen)
  })

  it.each(['/xl/worksheets/sheet1.xml', '/xl/drawings/missing.xml'])('still rejects a wrong or missing package-root drawing part: %s', async (target) => {
    const zip = await JSZip.loadAsync(await buildV1CompatibilityFixture())
    const path = 'xl/worksheets/_rels/sheet1.xml.rels'
    zip.file(path, (await zip.file(path)!.async('string')).replace('../drawings/drawing1.xml', target))
    await expect(readBasicWorkbook(await zip.generateAsync({ type: 'nodebuffer' }))).rejects.toThrow('drawing relationship target is unsafe or missing')
  })

  it('attaches imported charts to the snapshot used by the headless SDK path', async () => {
    const imported = await readBasicWorkbook(await buildV1CompatibilityFixture())
    expect(imported.snapshot.sheets[0]?.visuals).toMatchObject([
      {
        drawingId: 'Baseline chart',
        sheetId: 'sheet-1',
        kind: 'chart',
        persistence: {
          chartPath: 'xl/charts/chart1.xml',
          drawingPath: 'xl/drawings/drawing1.xml',
          drawingIndex: 0,
        },
        chart: {
          chartTypes: ['barChart'],
          title: 'Baseline values',
          series: [{ name: 'Values', categories: ['First', 'Second'], values: [10, 20] }],
        },
      },
    ])
  })

  it('imports stable identity, native locators, one-cell extent, and chart caches', async () => {
    const visuals = await importSheetCharts(packageWith(drawing, chart), worksheetPath, 'sheet-1')
    expect(visuals).toHaveLength(1)
    expect(visuals[0]).toMatchObject({
      drawingId: '销售图表一',
      sheetId: 'sheet-1',
      kind: 'chart',
      anchor: {
        kind: 'oneCell',
        fromRow: 4,
        fromColumn: 3,
        fromRowOffset: 19_050,
        fromColumnOffset: 9_525,
        widthEmu: 4_572_000,
        heightEmu: 2_743_200,
      },
      persistence: {
        chartPath: 'xl/charts/chart1.xml',
        drawingPath: 'xl/drawings/drawing1.xml',
        drawingIndex: 0,
      },
      chart: {
        chartTypes: ['barChart'],
        barDirection: 'col',
        grouping: 'clustered',
        title: '季度收入',
        legend: 'bottom',
        series: [
          {
            name: '收入',
            categories: ['第一季', '第二季'],
            values: [12, 18],
            categoriesRef: 'Data!$A$2:$A$3',
            valuesRef: 'Data!$B$2:$B$3',
          },
        ],
      },
    })
  })

  it('uses a deterministic fallback when cNvPr has no usable name', async () => {
    const unnamed = drawing.replace(' name="销售图表一"', '')
    const first = await importSheetCharts(packageWith(unnamed, chart), worksheetPath, 'sheet-1')
    const second = await importSheetCharts(packageWith(unnamed, chart), worksheetPath, 'sheet-1')
    expect(first[0]?.drawingId).toMatch(/^native-chart-[0-9a-f]{16}$/)
    expect(second[0]?.drawingId).toBe(first[0]?.drawingId)
  })

  it('restores the exact Cata type, source decisions, and option presence', async () => {
    const generated = buildCataChartXml({
      type: 'markerLine',
      title: '季度收入',
      series: [{ name: '收入', categories: ['一', '二'], values: [12, 18] }],
      source: {
        sheetId: 'sheet-1',
        dataRange: { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
        firstRowAsHeader: true,
        firstColumnAsCategory: true,
        useColumnAsSeries: true,
      },
      options: { chartSpace: { roundedCorners: false }, legend: { visible: false } },
    })
    const visuals = await importSheetCharts(
      packageWith(drawing, generated),
      worksheetPath,
      'sheet-1',
    )
    expect(visuals[0]?.chart.cata).toEqual({
      type: 'markerLine',
      source: {
        sheetId: 'sheet-1',
        dataRange: { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
        firstRowAsHeader: true,
        firstColumnAsCategory: true,
        useColumnAsSeries: true,
      },
      options: { chartSpace: { roundedCorners: false }, legend: { visible: false } },
    })
  })

  it('restores bubble size caches and references written by the Cata builder', async () => {
    const generated = buildCataChartXml({
      type: 'bubble',
      title: '气泡',
      series: [
        {
          name: '气泡一',
          categories: ['1', '2'],
          values: [12, 18],
          bubbleSizes: [5, 6],
          bubbleSizeRef: "'Data'!$C$2:$C$3",
        },
      ],
    })
    const visuals = await importSheetCharts(
      packageWith(drawing, generated),
      worksheetPath,
      'sheet-1',
    )
    expect(visuals[0]?.chart.series[0]).toMatchObject({
      name: '气泡一',
      categories: ['1', '2'],
      values: [12, 18],
      bubbleSizes: [5, 6],
      bubbleSizeRef: "'Data'!$C$2:$C$3",
    })
  })

  it('reopens the extension-backed wordCloud family without degrading it', async () => {
    const generated = buildCataChartXml({
      type: 'wordCloud',
      title: '词云',
      series: [{ name: '频率', categories: ['安全', '效率'], values: [5, 3] }],
      source: {
        sheetId: 'sheet-1',
        dataRange: { startRow: 0, startColumn: 0, endRow: 2, endColumn: 1 },
        firstRowAsHeader: true,
        firstColumnAsCategory: true,
        useColumnAsSeries: true,
      },
    })
    const visuals = await importSheetCharts(
      packageWith(drawing, generated),
      worksheetPath,
      'sheet-1',
    )
    expect(visuals[0]?.chart).toMatchObject({
      chartTypes: ['wordCloud'],
      title: '词云',
      series: [{ name: '频率', categories: ['安全', '效率'], values: [5, 3] }],
      cata: { type: 'wordCloud' },
    })
  })

  it('ignores a chartless drawing that has no relationships part', async () => {
    const entries = new Map<string, string>([
      [
        'xl/worksheets/_rels/sheet1.xml.rels',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>' +
          '</Relationships>',
      ],
      [
        'xl/drawings/drawing1.xml',
        '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing">' +
          '<xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>' +
          '<xdr:to><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>' +
          '<xdr:sp/><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>',
      ],
    ])
    const reader = {
      has: async (path: string) => entries.has(path),
      readText: async (path: string) => entries.get(path)!,
    }
    await expect(importSheetCharts(reader, worksheetPath, 'sheet-1')).resolves.toEqual([])
  })

  it('rejects unsafe or missing relationship targets instead of inventing a chart', async () => {
    const invalid = packageWith(drawing, chart)
    const original = invalid.readText
    invalid.readText = async (path: string) =>
      path.endsWith('drawing1.xml.rels')
        ? '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../../outside.xml"/></Relationships>'
        : original(path)
    await expect(importSheetCharts(invalid, worksheetPath, 'sheet-1')).rejects.toThrow(
      /unsafe|outside/i,
    )
  })
})
