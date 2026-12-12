import type {
  ChartSeriesVisualState,
  ChartVisualState,
  SheetVisual,
  SheetVisualAnchor,
  CataChartState,
} from '../domain/chart-visual'
import {
  parseCataChartType,
  type CataChartOptions,
} from '../domain/cata-chart-types'
import { relsPathFor, resolveRelTarget } from './xlsx-drawing-add'
import {
  parseNamespacedXml,
  parseRelationshipsStrict,
  type NamespacedXmlElement,
  type PackageRelationship,
} from './ooxml-package-xml'

const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing'
const CHART_NS = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const DRAWINGML_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const CATA_CHART_NS = 'urn:cata:cata:chart'
const OFFICE_REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const DRAWING_REL_TYPE = `${OFFICE_REL_NS}/drawing`
const CHART_REL_TYPE = `${OFFICE_REL_NS}/chart`
const MAX_XML_PART_BYTES = 10 * 1024 * 1024
const MAX_XML_TOTAL_BYTES = 20 * 1024 * 1024
const EMU_PER_PIXEL = 9_525
const DEFAULT_COLUMN_PIXELS = 64
const DEFAULT_ROW_PIXELS = 20

export interface ChartPackageReader {
  has(path: string): Promise<boolean>
  readText(path: string): Promise<string>
  uncompressedSize?(path: string): Promise<number | undefined>
}

interface XmlBudget {
  totalBytes: number
  readonly textByPath: Map<string, string>
}

function children(
  element: NamespacedXmlElement,
  namespaceUri: string,
  localName: string,
): NamespacedXmlElement[] {
  return element.children.filter(
    (child) => child.namespaceUri === namespaceUri && child.localName === localName,
  )
}

function descendants(
  element: NamespacedXmlElement,
  namespaceUri: string,
  localName: string,
): NamespacedXmlElement[] {
  const result: NamespacedXmlElement[] = []
  const pending = [...element.children]
  while (pending.length > 0) {
    const current = pending.shift()!
    if (current.namespaceUri === namespaceUri && current.localName === localName)
      result.push(current)
    pending.unshift(...current.children)
  }
  return result
}

function attribute(
  element: NamespacedXmlElement,
  namespaceUri: string | undefined,
  localName: string,
): string | undefined {
  return element.attributes.find(
    (candidate) => candidate.namespaceUri === namespaceUri && candidate.localName === localName,
  )?.value
}

function oneChild(
  element: NamespacedXmlElement,
  namespaceUri: string,
  localName: string,
  context: string,
): NamespacedXmlElement {
  const matches = children(element, namespaceUri, localName)
  if (matches.length !== 1) throw new Error(`${context} must contain exactly one ${localName}`)
  return matches[0]!
}

function finiteInteger(raw: string, context: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) throw new Error(`${context} is not an unsigned integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value > maximum) throw new Error(`${context} is out of range`)
  return value
}

function childInteger(
  element: NamespacedXmlElement,
  localName: string,
  context: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  const child = oneChild(element, DRAWING_NS, localName, context)
  return finiteInteger(child.text.trim(), `${context}/${localName}`, maximum)
}

function marker(element: NamespacedXmlElement, context: string) {
  return {
    row: childInteger(element, 'row', context, 1_048_575),
    column: childInteger(element, 'col', context, 16_383),
    rowOffset: childInteger(element, 'rowOff', context),
    columnOffset: childInteger(element, 'colOff', context),
  }
}

function positiveExtent(element: NamespacedXmlElement, name: 'cx' | 'cy', context: string): number {
  const raw = attribute(element, undefined, name)
  if (raw === undefined) throw new Error(`${context} is missing ${name}`)
  const value = finiteInteger(raw, `${context}/${name}`)
  if (value === 0) throw new Error(`${context}/${name} must be positive`)
  return value
}

function parseAnchor(anchor: NamespacedXmlElement, context: string): SheetVisualAnchor {
  if (anchor.localName === 'twoCellAnchor') {
    const from = marker(oneChild(anchor, DRAWING_NS, 'from', context), `${context}/from`)
    const to = marker(oneChild(anchor, DRAWING_NS, 'to', context), `${context}/to`)
    return {
      kind: 'twoCell',
      fromRow: from.row,
      fromColumn: from.column,
      fromRowOffset: from.rowOffset,
      fromColumnOffset: from.columnOffset,
      toRow: to.row,
      toColumn: to.column,
      toRowOffset: to.rowOffset,
      toColumnOffset: to.columnOffset,
    }
  }
  if (anchor.localName === 'oneCellAnchor') {
    const from = marker(oneChild(anchor, DRAWING_NS, 'from', context), `${context}/from`)
    const ext = oneChild(anchor, DRAWING_NS, 'ext', context)
    return {
      kind: 'oneCell',
      fromRow: from.row,
      fromColumn: from.column,
      fromRowOffset: from.rowOffset,
      fromColumnOffset: from.columnOffset,
      toRow: from.row,
      toColumn: from.column,
      toRowOffset: from.rowOffset,
      toColumnOffset: from.columnOffset,
      widthEmu: positiveExtent(ext, 'cx', `${context}/ext`),
      heightEmu: positiveExtent(ext, 'cy', `${context}/ext`),
    }
  }
  if (anchor.localName !== 'absoluteAnchor')
    throw new Error(`${context} has an unknown anchor kind`)
  const pos = oneChild(anchor, DRAWING_NS, 'pos', context)
  const ext = oneChild(anchor, DRAWING_NS, 'ext', context)
  const x = finiteInteger(attribute(pos, undefined, 'x') ?? '', `${context}/pos/x`)
  const y = finiteInteger(attribute(pos, undefined, 'y') ?? '', `${context}/pos/y`)
  const widthEmu = positiveExtent(ext, 'cx', `${context}/ext`)
  const heightEmu = positiveExtent(ext, 'cy', `${context}/ext`)
  const columnWidth = DEFAULT_COLUMN_PIXELS * EMU_PER_PIXEL
  const rowHeight = DEFAULT_ROW_PIXELS * EMU_PER_PIXEL
  const fromColumn = Math.floor(x / columnWidth)
  const fromRow = Math.floor(y / rowHeight)
  if (fromColumn > 16_383 || fromRow > 1_048_575) throw new Error(`${context}/pos is out of range`)
  return {
    kind: 'absolute',
    fromRow,
    fromColumn,
    fromRowOffset: y % rowHeight,
    fromColumnOffset: x % columnWidth,
    toRow: fromRow,
    toColumn: fromColumn,
    toRowOffset: y % rowHeight,
    toColumnOffset: x % columnWidth,
    widthEmu,
    heightEmu,
  }
}

function valueAttribute(element: NamespacedXmlElement, localName: string): string | undefined {
  const child = descendants(element, CHART_NS, localName)[0]
  return child === undefined ? undefined : attribute(child, undefined, 'val')
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function boundedIndex(value: unknown, maximum: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum
}

function parseCataState(
  root: NamespacedXmlElement,
  path: string,
): CataChartState | undefined {
  const elements = descendants(root, CATA_CHART_NS, 'state')
  if (elements.length === 0) return undefined
  if (elements.length !== 1) throw new Error(`${path} contains duplicate Cata chart state`)
  let parsed: unknown
  try {
    parsed = JSON.parse(elements[0]!.text)
  } catch {
    throw new Error(`${path} contains malformed Cata chart state`)
  }
  const state = record(parsed)
  const source = record(state?.source)
  const dataRange = record(source?.dataRange)
  if (
    state === undefined ||
    typeof state.type !== 'string' ||
    source === undefined ||
    typeof source.sheetId !== 'string' ||
    source.sheetId.length === 0 ||
    dataRange === undefined ||
    !boundedIndex(dataRange.startRow, 1_048_575) ||
    !boundedIndex(dataRange.endRow, 1_048_575) ||
    !boundedIndex(dataRange.startColumn, 16_383) ||
    !boundedIndex(dataRange.endColumn, 16_383) ||
    dataRange.endRow < dataRange.startRow ||
    dataRange.endColumn < dataRange.startColumn ||
    typeof source.firstRowAsHeader !== 'boolean' ||
    typeof source.firstColumnAsCategory !== 'boolean' ||
    typeof source.useColumnAsSeries !== 'boolean' ||
    (state.options !== undefined && record(state.options) === undefined)
  ) {
    throw new Error(`${path} contains invalid Cata chart state`)
  }
  const descriptor = parseCataChartType(state.type)
  return {
    type: descriptor.name,
    source: {
      sheetId: source.sheetId,
      dataRange: {
        startRow: dataRange.startRow,
        startColumn: dataRange.startColumn,
        endRow: dataRange.endRow,
        endColumn: dataRange.endColumn,
      },
      firstRowAsHeader: source.firstRowAsHeader,
      firstColumnAsCategory: source.firstColumnAsCategory,
      useColumnAsSeries: source.useColumnAsSeries,
    },
    ...(state.options === undefined
      ? {}
      : { options: state.options as unknown as CataChartOptions }),
  }
}

function firstFormula(element: NamespacedXmlElement): string | undefined {
  const formula = descendants(element, CHART_NS, 'f')[0]?.text.trim()
  return formula === '' ? undefined : formula
}

function cacheValues(element: NamespacedXmlElement): string[] {
  return descendants(element, CHART_NS, 'pt')
    .map((point, order) => ({
      index: Number(attribute(point, undefined, 'idx') ?? order),
      value: descendants(point, CHART_NS, 'v')[0]?.text ?? '',
    }))
    .filter((point) => Number.isSafeInteger(point.index) && point.index >= 0)
    .sort((left, right) => left.index - right.index)
    .map((point) => point.value)
}

function seriesName(series: NamespacedXmlElement): string {
  const tx = children(series, CHART_NS, 'tx')[0]
  if (tx === undefined) return ''
  const cached = cacheValues(tx)[0]
  if (cached !== undefined) return cached
  return descendants(tx, CHART_NS, 'v')[0]?.text ?? ''
}

function seriesData(series: NamespacedXmlElement): ChartSeriesVisualState {
  const title = children(series, CHART_NS, 'tx')[0]
  const nameRef = title === undefined ? undefined : firstFormula(title)
  const category = children(series, CHART_NS, 'cat')[0] ?? children(series, CHART_NS, 'xVal')[0]
  const values =
    children(series, CHART_NS, 'val')[0] ??
    children(series, CHART_NS, 'yVal')[0] ??
    children(series, CHART_NS, 'bubbleSize')[0]
  const bubbleSize = children(series, CHART_NS, 'bubbleSize')[0]
  const rawValues = values === undefined ? [] : cacheValues(values)
  const categories = category === undefined ? [] : cacheValues(category)
  const valuesRef = values === undefined ? undefined : firstFormula(values)
  const categoriesRef = category === undefined ? undefined : firstFormula(category)
  const numberFormat =
    values === undefined ? undefined : descendants(values, CHART_NS, 'formatCode')[0]?.text.trim()
  const categoryFormat =
    category === undefined
      ? undefined
      : descendants(category, CHART_NS, 'formatCode')[0]?.text.trim()
  const bubbleSizes =
    bubbleSize === undefined
      ? undefined
      : cacheValues(bubbleSize)
          .map((raw) => Number(raw))
          .filter((value) => Number.isFinite(value))
  const bubbleSizeRef = bubbleSize === undefined ? undefined : firstFormula(bubbleSize)
  return {
    name: seriesName(series),
    ...(nameRef === undefined ? {} : { nameRef }),
    categories,
    values: rawValues.map((raw) => Number(raw)).filter((value) => Number.isFinite(value)),
    ...(valuesRef === undefined ? {} : { valuesRef }),
    ...(categoriesRef === undefined ? {} : { categoriesRef }),
    ...(numberFormat === undefined || numberFormat === '' ? {} : { numberFormat }),
    ...(categoryFormat === undefined || categoryFormat === '' ? {} : { categoryFormat }),
    ...(bubbleSizes === undefined ? {} : { bubbleSizes }),
    ...(bubbleSizeRef === undefined ? {} : { bubbleSizeRef }),
  }
}

const PLOT_NAMES = new Set([
  'barChart',
  'bar3DChart',
  'lineChart',
  'line3DChart',
  'areaChart',
  'area3DChart',
  'pieChart',
  'pie3DChart',
  'doughnutChart',
  'ofPieChart',
  'scatterChart',
  'bubbleChart',
  'radarChart',
  'stockChart',
])

function parseWordCloudSeries(root: NamespacedXmlElement, path: string): ChartSeriesVisualState[] {
  return descendants(root, CATA_CHART_NS, 'series').map((element) => {
    const name = attribute(element, undefined, 'name')
    const rawCategories = attribute(element, undefined, 'categories')
    const rawValues = attribute(element, undefined, 'values')
    let categories: unknown
    let values: unknown
    try {
      categories = JSON.parse(rawCategories ?? '')
      values = JSON.parse(rawValues ?? '')
    } catch {
      throw new Error(`${path} contains malformed wordCloud series metadata`)
    }
    if (
      name === undefined ||
      !Array.isArray(categories) ||
      categories.some((value) => typeof value !== 'string') ||
      !Array.isArray(values) ||
      values.some((value) => typeof value !== 'number' || !Number.isFinite(value))
    ) {
      throw new Error(`${path} contains invalid wordCloud series metadata`)
    }
    return { name, categories, values }
  })
}

function parseChart(root: NamespacedXmlElement, path: string): ChartVisualState {
  if (root.namespaceUri !== CHART_NS || root.localName !== 'chartSpace') {
    throw new Error(`${path} is not a chartSpace part`)
  }
  const chart = descendants(root, CHART_NS, 'chart')[0]
  if (chart === undefined) throw new Error(`${path} is missing chart`)
  const plotArea = children(chart, CHART_NS, 'plotArea')[0]
  if (plotArea === undefined) throw new Error(`${path} is missing plotArea`)
  const plots = plotArea.children.filter(
    (child) => child.namespaceUri === CHART_NS && PLOT_NAMES.has(child.localName),
  )
  const title = children(chart, CHART_NS, 'title')[0]
  const richTitle = title === undefined ? [] : descendants(title, DRAWINGML_NS, 't')
  const cachedTitle = title === undefined ? [] : descendants(title, CHART_NS, 'v')
  const titleText = [...richTitle, ...cachedTitle].map((node) => node.text).join('')
  const cata = parseCataState(root, path)
  if (plots.length === 0) {
    if (cata?.type !== 'wordCloud') {
      throw new Error(`${path} contains no supported chart plot`)
    }
    const series = parseWordCloudSeries(root, path)
    if (series.length === 0) throw new Error(`${path} contains no wordCloud series metadata`)
    return { chartTypes: ['wordCloud'], title: titleText, series, legend: 'none', cata }
  }
  const legend = children(chart, CHART_NS, 'legend')[0]
  const legendPosition = legend === undefined ? undefined : valueAttribute(legend, 'legendPos')
  const legendByCode: Record<string, ChartVisualState['legend']> = {
    r: 'right',
    b: 'bottom',
    t: 'top',
    l: 'left',
    tr: 'right',
  }
  const rawGrouping = valueAttribute(plots[0]!, 'grouping')
  const grouping =
    rawGrouping === 'clustered' ||
    rawGrouping === 'stacked' ||
    rawGrouping === 'percentStacked' ||
    rawGrouping === 'standard'
      ? rawGrouping
      : undefined
  return {
    chartTypes: plots.map((plot) => plot.localName),
    title: titleText,
    series: plots.flatMap((plot) => children(plot, CHART_NS, 'ser').map(seriesData)),
    ...(legend === undefined
      ? { legend: 'none' as const }
      : { legend: legendByCode[legendPosition ?? 'r'] ?? 'right' }),
    ...(grouping === undefined ? {} : { grouping }),
    ...(valueAttribute(plots[0]!, 'barDir') === undefined
      ? {}
      : { barDirection: valueAttribute(plots[0]!, 'barDir') }),
    ...(cata === undefined ? {} : { cata }),
  }
}

function stableHash(parts: readonly string[]): string {
  const bytes = new TextEncoder()
  const prime = 0x100000001b3n
  let hash = 0xcbf29ce484222325n
  for (const part of parts) {
    for (const byte of bytes.encode(part)) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * prime)
    }
    hash = BigInt.asUintN(64, hash * prime)
  }
  return hash.toString(16).padStart(16, '0')
}

function relationshipById(
  relationships: readonly PackageRelationship[],
  id: string,
  type: string,
  context: string,
): PackageRelationship {
  const relationship = relationships.find((candidate) => candidate.id === id)
  if (
    relationship === undefined ||
    relationship.type !== type ||
    relationship.targetMode !== undefined
  ) {
    throw new Error(`${context} references a missing, external, or invalid relationship`)
  }
  return relationship
}

function resolvePart(fromPart: string, target: string, kind: 'drawing' | 'chart'): string {
  const path = resolveRelTarget(fromPart, target)
  const pattern =
    kind === 'drawing'
      ? /^xl\/drawings\/[A-Za-z0-9._-]+\.xml$/
      : /^xl\/charts\/[A-Za-z0-9._-]+\.xml$/
  if (!pattern.test(path))
    throw new Error(`unsafe ${kind} relationship target outside its OOXML directory`)
  return path
}

async function readXml(
  reader: ChartPackageReader,
  path: string,
  budget: XmlBudget,
): Promise<string> {
  const cached = budget.textByPath.get(path)
  if (cached !== undefined) return cached
  if (!(await reader.has(path))) throw new Error(`missing OOXML part ${path}`)
  const declared = await reader.uncompressedSize?.(path)
  if (declared !== undefined && declared > MAX_XML_PART_BYTES)
    throw new Error(`${path} is too large`)
  const text = await reader.readText(path)
  const bytes = new TextEncoder().encode(text).byteLength
  if (bytes > MAX_XML_PART_BYTES) throw new Error(`${path} is too large`)
  budget.totalBytes += bytes
  if (budget.totalBytes > MAX_XML_TOTAL_BYTES)
    throw new Error('chart XML exceeds the total size limit')
  budget.textByPath.set(path, text)
  return text
}

export async function importSheetCharts(
  reader: ChartPackageReader,
  worksheetPath: string,
  sheetId: string,
): Promise<SheetVisual[]> {
  const budget: XmlBudget = { totalBytes: 0, textByPath: new Map() }
  const sheetRelsPath = relsPathFor(worksheetPath)
  if (!(await reader.has(sheetRelsPath))) return []
  const sheetRelationships = parseRelationshipsStrict(
    await readXml(reader, sheetRelsPath, budget),
    sheetRelsPath,
  )
  const drawingRelationships = sheetRelationships.filter(
    (relationship) =>
      relationship.type === DRAWING_REL_TYPE && relationship.targetMode === undefined,
  )
  if (drawingRelationships.length === 0) return []
  if (drawingRelationships.length !== 1) throw new Error(`${worksheetPath} has multiple drawings`)
  const drawingRelationship = drawingRelationships[0]!
  const drawingPath = resolvePart(worksheetPath, drawingRelationship.target, 'drawing')
  const drawingRoot = parseNamespacedXml(await readXml(reader, drawingPath, budget), drawingPath)
  if (drawingRoot.namespaceUri !== DRAWING_NS || drawingRoot.localName !== 'wsDr') {
    throw new Error(`${drawingPath} is not a spreadsheet drawing`)
  }
  const anchors = drawingRoot.children.filter(
    (child) =>
      child.namespaceUri === DRAWING_NS &&
      ['oneCellAnchor', 'twoCellAnchor', 'absoluteAnchor'].includes(child.localName),
  )
  const chartAnchors = anchors
    .map((anchor, drawingIndex) => ({
      anchor,
      drawingIndex,
      chartElements: descendants(anchor, CHART_NS, 'chart'),
    }))
    .filter((entry) => entry.chartElements.length > 0)
  if (chartAnchors.length === 0) return []
  const drawingRelsPath = relsPathFor(drawingPath)
  const drawingRelationshipsById = parseRelationshipsStrict(
    await readXml(reader, drawingRelsPath, budget),
    drawingRelsPath,
  )
  const visuals: SheetVisual[] = []
  for (const { anchor, drawingIndex, chartElements } of chartAnchors) {
    if (chartElements.length !== 1)
      throw new Error(`${drawingPath} anchor ${drawingIndex} has multiple charts`)
    const relationId = attribute(chartElements[0]!, OFFICE_REL_NS, 'id')
    if (relationId === undefined || relationId.length === 0) {
      throw new Error(`${drawingPath} anchor ${drawingIndex} is missing chart relationship id`)
    }
    const chartRelationship = relationshipById(
      drawingRelationshipsById,
      relationId,
      CHART_REL_TYPE,
      `${drawingPath} anchor ${drawingIndex}`,
    )
    const chartPath = resolvePart(drawingPath, chartRelationship.target, 'chart')
    const publicName = descendants(anchor, DRAWING_NS, 'cNvPr')
      .map((element) => attribute(element, undefined, 'name'))
      .find((name) => name !== undefined && name.length > 0)
    const hash = stableHash([sheetId, drawingPath, String(drawingIndex), chartPath])
    const drawingId = publicName ?? `native-chart-${hash}`
    visuals.push({
      id: `native-visual-${hash}`,
      drawingId,
      sheetId,
      kind: 'chart',
      anchor: parseAnchor(anchor, `${drawingPath} anchor ${drawingIndex}`),
      chart: parseChart(
        parseNamespacedXml(await readXml(reader, chartPath, budget), chartPath),
        chartPath,
      ),
      persistence: {
        chartPath,
        drawingPath,
        drawingIndex,
        relationshipTarget: chartRelationship.target,
      },
    })
  }
  return visuals
}
