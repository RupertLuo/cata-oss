import {
  appendXmlRootChild,
  parseContentTypesStrict,
  parseNamespacedXmlDocument,
  parseRelationshipsPart,
  type NamespacedXmlElement,
  type ParsedNamespacedXmlDocument,
  type XmlElementSourceOffsets,
} from './ooxml-package-xml'
import { buildCataChartXml } from './xlsx-chart-build'
import type { CataChartSourceState } from '../domain/chart-visual'
import type { CataChartOptions, CataChartTypeName } from '../domain/cata-chart-types'
export { parseContentTypesStrict } from './ooxml-package-xml'
export type { ContentTypeRegistrations } from './ooxml-package-xml'

/// Persists visuals created in the editor (charts for now) as brand-new
/// OOXML parts: a chart part, a drawing part (created or extended), the
/// worksheet/drawing relationships, and the [Content_Types].xml overrides.

export class VisualAddError extends Error {}

export interface DrawingAnchor {
  readonly kind?: 'oneCell' | 'twoCell' | 'absolute' | undefined
  readonly fromRow: number
  readonly fromColumn: number
  readonly fromRowOffset: number
  readonly fromColumnOffset: number
  readonly toRow: number
  readonly toColumn: number
  readonly toRowOffset: number
  readonly toColumnOffset: number
  readonly widthEmu?: number | undefined
  readonly heightEmu?: number | undefined
}

export interface ChartAddSeries {
  readonly name: string
  readonly categories: readonly string[]
  readonly values: readonly number[]
  readonly valuesRef?: string | undefined
  readonly categoriesRef?: string | undefined
  readonly bubbleSizes?: readonly number[] | undefined
  readonly bubbleSizeRef?: string | undefined
  readonly color?: string | undefined
  /// Per-point fills (`c:dPt`), keyed by 0-based point index.
  readonly pointColors?: Readonly<Record<string, string>> | undefined
  /// Pie/doughnut whole-ring explosion, % of radius.
  readonly explosionPct?: number | undefined
  /// Per-slice explosion overrides, keyed by 0-based point index.
  readonly pointExplosions?: Readonly<Record<string, number>> | undefined
}

export interface ChartAdd {
  /// Public Cata drawing_id persisted as xdr:cNvPr/@name.
  readonly drawingId?: string | undefined
  readonly cataType?: CataChartTypeName | undefined
  readonly cataOptions?: CataChartOptions | undefined
  readonly cataSource?: CataChartSourceState | undefined
  /// 'combo' plots the last series as a line on a secondary right axis, the
  /// rest as clustered columns (single series degrades to plain columns).
  readonly chartType:
    'column' | 'bar' | 'line' | 'area' | 'pie' | 'scatter' | 'radar' | 'doughnut' | 'combo'
  readonly title: string
  readonly series: readonly ChartAddSeries[]
  readonly legend?: 'none' | 'right' | 'bottom' | 'top' | 'left' | undefined
  readonly dataLabels?: 'none' | 'value' | 'percent' | 'category-percent' | undefined
  readonly dataLabelPosition?: 'center' | 'inside-end' | 'outside-end' | undefined
  /// c:numFmt formatCode, written with sourceLinked="0".
  readonly dataLabelFormat?: string | undefined
  readonly axisTitles?:
    | {
        readonly category?: string | undefined
        readonly value?: string | undefined
      }
    | undefined
  /// Bar/line/area stacking; unset writes clustered/standard.
  readonly grouping?: 'clustered' | 'stacked' | 'percentStacked' | 'standard' | undefined
  /// true adds value-axis major gridlines; false/unset writes none.
  readonly gridlines?: boolean | undefined
  readonly valueAxis?:
    | {
        readonly min?: number | undefined
        readonly max?: number | undefined
      }
    | undefined
  readonly gapWidthPct?: number | undefined
  readonly holeSizePct?: number | undefined
}

export interface ShapeAdd {
  readonly shapeType: string
  readonly fillColor?: string | undefined
  readonly text?: string | undefined
  readonly isTextBox?: boolean | undefined
}

export interface ImageAdd {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif'
  readonly base64: string
  readonly widthPx?: number | undefined
  readonly heightPx?: number | undefined
  readonly visualId?: string | undefined
}

export interface VisualAddition {
  readonly worksheetPath: string
  readonly anchor: DrawingAnchor
  readonly chart?: ChartAdd | undefined
  readonly shape?: ShapeAdd | undefined
  readonly image?: ImageAdd | undefined
}

/// Structural view of the gateway's PackageEditor: reads see earlier
/// overlay writes, so successive additions compose.
export interface MutablePackage {
  paths(): Promise<readonly string[]>
  has(path: string): Promise<boolean>
  readText(path: string): Promise<string>
  write(path: string, content: string): void
  add(path: string, content: string): void
  addBinary(path: string, bytes: Uint8Array): void
  remove(path: string): void
}

const DRAWING_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing'
const CHART_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart'
const IMAGE_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'
const SPREADSHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const SPREADSHEET_DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing'
const DRAWING_MAIN_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const OFFICE_REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const IMAGE_EXTENSIONS: Record<ImageAdd['mediaType'], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/gif': 'gif',
}
const DRAWING_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.drawing+xml'
const CHART_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml'

export async function applyVisualAdditions(
  pkg: MutablePackage,
  additions: readonly VisualAddition[],
  touchedEntries: Set<string>,
): Promise<void> {
  for (const addition of additions) {
    const drawing = await ensureSheetDrawing(pkg, addition.worksheetPath, touchedEntries)
    if (addition.chart) {
      const chartPath = await allocatePartPath(pkg, 'xl/charts/chart', '.xml')
      pkg.add(chartPath, buildChartXml(addition.chart))
      touchedEntries.add(chartPath)
      await registerContentTypeOverride(pkg, chartPath, CHART_CONTENT_TYPE, touchedEntries)
      const chartRelId = await appendRelationship(
        pkg,
        relsPathFor(drawing.path),
        CHART_REL_TYPE,
        relativeTarget(drawing.path, chartPath),
      )
      touchedEntries.add(relsPathFor(drawing.path))
      await appendChartAnchor(
        pkg,
        drawing.path,
        addition.anchor,
        chartRelId,
        addition.chart.drawingId,
      )
    } else if (addition.shape) {
      const shape = addition.shape
      await appendAnchor(pkg, drawing.path, addition.anchor, (shapeId) => shapeXml(shapeId, shape))
    } else if (addition.image) {
      const image = addition.image
      const extension = IMAGE_EXTENSIONS[image.mediaType]
      const mediaPath = await allocatePartPath(pkg, 'xl/media/image', `.${extension}`)
      pkg.addBinary(mediaPath, Uint8Array.from(Buffer.from(image.base64, 'base64')))
      touchedEntries.add(mediaPath)
      await registerContentTypeDefault(pkg, extension, image.mediaType, touchedEntries)
      const imageRelId = await appendRelationship(
        pkg,
        relsPathFor(drawing.path),
        IMAGE_REL_TYPE,
        relativeTarget(drawing.path, mediaPath),
      )
      touchedEntries.add(relsPathFor(drawing.path))
      if (image.widthPx !== undefined && image.heightPx !== undefined) {
        await appendImageAnchor(
          pkg,
          drawing.path,
          addition.anchor,
          image.widthPx,
          image.heightPx,
          imageRelId,
          image.visualId,
        )
      } else {
        await appendAnchor(pkg, drawing.path, addition.anchor, (shapeId) =>
          pictureXml(shapeId, imageRelId, image.visualId),
        )
      }
    } else {
      throw new VisualAddError('A visual addition carries exactly one of chart, shape, or image.')
    }
    touchedEntries.add(drawing.path)
  }
}

/// Finds the sheet's drawing part, creating (and wiring) one if absent.
async function ensureSheetDrawing(
  pkg: MutablePackage,
  worksheetPath: string,
  touchedEntries: Set<string>,
): Promise<{ path: string }> {
  const sheetRelsPath = relsPathFor(worksheetPath)
  if (await pkg.has(sheetRelsPath)) {
    const rels = await pkg.readText(sheetRelsPath)
    const matches = parseRelationshipsPart(rels, sheetRelsPath).relationships.filter(
      (relationship) => relationship.type === DRAWING_REL_TYPE,
    )
    if (matches.length > 1) {
      throw new VisualAddError(`${sheetRelsPath} has multiple drawing relationships.`)
    }
    const existing = matches[0]
    if (existing) {
      const path = resolveRelTarget(worksheetPath, existing.target)
      if (!/^xl\/drawings\/[A-Za-z0-9._-]+\.xml$/.test(path) || !(await pkg.has(path))) {
        throw new VisualAddError(`${sheetRelsPath} has an unsafe drawing relationship target.`)
      }
      return { path }
    }
  }
  const drawingPath = await allocatePartPath(pkg, 'xl/drawings/drawing', '.xml')
  pkg.add(
    drawingPath,
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"' +
      ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"></xdr:wsDr>',
  )
  touchedEntries.add(drawingPath)
  await registerContentTypeOverride(pkg, drawingPath, DRAWING_CONTENT_TYPE, touchedEntries)
  const relId = await appendRelationship(
    pkg,
    sheetRelsPath,
    DRAWING_REL_TYPE,
    relativeTarget(worksheetPath, drawingPath),
  )
  touchedEntries.add(sheetRelsPath)
  await insertWorksheetDrawingElement(pkg, worksheetPath, relId, touchedEntries)
  return { path: drawingPath }
}

/// `<drawing>` sits near the end of CT_Worksheet — before the trailing
/// optional members if any of them are present.
const AFTER_DRAWING_ELEMENTS = [
  'legacyDrawing',
  'legacyDrawingHF',
  'picture',
  'oleObjects',
  'controls',
  'webPublishItems',
  'tableParts',
  'extLst',
] as const

async function insertWorksheetDrawingElement(
  pkg: MutablePackage,
  worksheetPath: string,
  relId: string,
  touchedEntries: Set<string>,
): Promise<void> {
  let xml = await pkg.readText(worksheetPath)
  let document = parseNamespacedXmlDocument(xml, worksheetPath)
  if (document.root.namespaceUri !== SPREADSHEET_NS || document.root.localName !== 'worksheet') {
    throw new VisualAddError(`${worksheetPath} is not a spreadsheet worksheet.`)
  }
  if (document.rootSource.selfClosing) {
    throw new VisualAddError(
      `${worksheetPath} is self-closing, but SpreadsheetML requires a sheetData child.`,
    )
  }
  const drawingLike = document.root.children.filter((child) => child.localName === 'drawing')
  if (drawingLike.some((child) => child.namespaceUri !== SPREADSHEET_NS)) {
    throw new VisualAddError(`${worksheetPath} has an unrecognized drawing namespace.`)
  }
  if (drawingLike.length > 0) {
    throw new VisualAddError(`${worksheetPath} already has a drawing element but no drawing rel.`)
  }
  const usedPrefixes = new Set(
    document.root.namespaceDeclarations.map((declaration) => declaration.prefix),
  )
  let relationshipPrefix = document.root.namespaceDeclarations.find(
    (declaration) => declaration.uri === OFFICE_REL_NS && declaration.prefix.length > 0,
  )?.prefix
  let injectRelationshipNamespace = false
  if (relationshipPrefix === undefined) {
    relationshipPrefix = 'r'
    let suffix = 1
    while (usedPrefixes.has(relationshipPrefix)) relationshipPrefix = `cataR${suffix++}`
    injectRelationshipNamespace = true
  }
  assertNoWorksheetPrefixShadow(
    document.root,
    document.root.prefix,
    relationshipPrefix,
    worksheetPath,
  )
  if (injectRelationshipNamespace) {
    xml = injectRootStartTagAttributes(
      xml,
      document.rootSource,
      ` xmlns:${relationshipPrefix}="${OFFICE_REL_NS}"`,
      worksheetPath,
    )
    document = parseNamespacedXmlDocument(xml, worksheetPath)
  }
  const worksheetPrefix = document.root.prefix.length === 0 ? '' : `${document.root.prefix}:`
  const element = `<${worksheetPrefix}drawing ${relationshipPrefix}:id="${escapeXmlAttribute(relId)}"/>`
  let insertAt = document.rootSource.endTagStart
  for (const [index, child] of document.root.children.entries()) {
    if (
      child.namespaceUri === SPREADSHEET_NS &&
      AFTER_DRAWING_ELEMENTS.includes(child.localName as (typeof AFTER_DRAWING_ELEMENTS)[number])
    ) {
      insertAt = Math.min(insertAt, document.directChildSources[index]!.startTagStart)
    }
  }
  pkg.write(worksheetPath, xml.slice(0, insertAt) + element + xml.slice(insertAt))
  touchedEntries.add(worksheetPath)
}

function injectRootStartTagAttributes(
  xml: string,
  source: XmlElementSourceOffsets,
  attributes: string,
  path: string,
): string {
  const rootStartTag = xml.slice(source.startTagStart, source.startTagEnd)
  const insertionAt = source.selfClosing ? source.startTagSlash : source.startTagEnd - 1
  if (
    rootStartTag[0] !== '<' ||
    insertionAt === undefined ||
    insertionAt < source.startTagStart ||
    insertionAt >= source.startTagEnd ||
    (source.selfClosing ? xml[insertionAt] !== '/' : xml[insertionAt] !== '>')
  ) {
    throw new VisualAddError(`${path} has inconsistent parsed root start-tag offsets.`)
  }
  const relativeInsertionAt = insertionAt - source.startTagStart
  const patchedRootStartTag =
    rootStartTag.slice(0, relativeInsertionAt) +
    attributes +
    rootStartTag.slice(relativeInsertionAt)
  return xml.slice(0, source.startTagStart) + patchedRootStartTag + xml.slice(source.startTagEnd)
}

function assertNoWorksheetPrefixShadow(
  root: NamespacedXmlElement,
  worksheetPrefix: string,
  relationshipPrefix: string,
  worksheetPath: string,
): void {
  const expected = new Map([
    [worksheetPrefix, SPREADSHEET_NS],
    [relationshipPrefix, OFFICE_REL_NS],
  ])
  const pending = [...root.children]
  while (pending.length > 0) {
    const child = pending.pop()!
    for (const declaration of child.namespaceDeclarations) {
      const expectedUri = expected.get(declaration.prefix)
      if (expectedUri !== undefined && declaration.uri !== expectedUri) {
        throw new VisualAddError(`${worksheetPath} shadows a required worksheet namespace prefix.`)
      }
    }
    pending.push(...child.children)
  }
}

async function appendAnchor(
  pkg: MutablePackage,
  drawingPath: string,
  anchor: DrawingAnchor,
  buildInner: (shapeId: number) => string,
): Promise<void> {
  const prepared = prepareDrawingForAppend(await pkg.readText(drawingPath), drawingPath)
  const xml = prepared.xml
  const marker = (row: number, column: number, rowOffset: number, columnOffset: number) =>
    `<xdr:col>${column}</xdr:col><xdr:colOff>${columnOffset}</xdr:colOff>` +
    `<xdr:row>${row}</xdr:row><xdr:rowOff>${rowOffset}</xdr:rowOff>`
  const element = rewriteDrawingFragment(
    '<xdr:twoCellAnchor>' +
      `<xdr:from>${marker(anchor.fromRow, anchor.fromColumn, anchor.fromRowOffset, anchor.fromColumnOffset)}</xdr:from>` +
      `<xdr:to>${marker(anchor.toRow, anchor.toColumn, anchor.toRowOffset, anchor.toColumnOffset)}</xdr:to>` +
      buildInner(nextShapeId(xml)) +
      '<xdr:clientData/>' +
      '</xdr:twoCellAnchor>',
    prepared.prefixes,
  )
  pkg.write(
    drawingPath,
    appendAndVerifyDrawingAnchor(prepared, element, 'twoCellAnchor', drawingPath),
  )
}

async function appendChartAnchor(
  pkg: MutablePackage,
  drawingPath: string,
  anchor: DrawingAnchor,
  chartRelId: string,
  drawingId: string | undefined,
): Promise<void> {
  if (anchor.kind !== 'oneCell') {
    await appendAnchor(pkg, drawingPath, anchor, (shapeId) =>
      chartFrameXml(shapeId, chartRelId, drawingId),
    )
    return
  }
  const widthEmu = anchor.widthEmu
  const heightEmu = anchor.heightEmu
  if (
    !Number.isSafeInteger(widthEmu) ||
    !Number.isSafeInteger(heightEmu) ||
    widthEmu === undefined ||
    heightEmu === undefined ||
    widthEmu < 1 ||
    heightEmu < 1
  ) {
    throw new VisualAddError('Chart one-cell extent must contain positive safe-integer EMUs.')
  }
  const prepared = prepareDrawingForAppend(await pkg.readText(drawingPath), drawingPath)
  const xml = prepared.xml
  const from =
    `<xdr:from><xdr:col>${anchor.fromColumn}</xdr:col>` +
    `<xdr:colOff>${anchor.fromColumnOffset}</xdr:colOff>` +
    `<xdr:row>${anchor.fromRow}</xdr:row><xdr:rowOff>${anchor.fromRowOffset}</xdr:rowOff></xdr:from>`
  const element = rewriteDrawingFragment(
    '<xdr:oneCellAnchor>' +
      from +
      `<xdr:ext cx="${widthEmu}" cy="${heightEmu}"/>` +
      chartFrameXml(nextShapeId(xml), chartRelId, drawingId) +
      '<xdr:clientData/>' +
      '</xdr:oneCellAnchor>',
    prepared.prefixes,
  )
  pkg.write(
    drawingPath,
    appendAndVerifyDrawingAnchor(prepared, element, 'oneCellAnchor', drawingPath),
  )
}

const EMU_PER_PIXEL = 9_525

async function appendImageAnchor(
  pkg: MutablePackage,
  drawingPath: string,
  anchor: DrawingAnchor,
  widthPx: number,
  heightPx: number,
  imageRelId: string,
  visualId: string | undefined,
): Promise<void> {
  if (
    !Number.isSafeInteger(widthPx) ||
    !Number.isSafeInteger(heightPx) ||
    widthPx < 1 ||
    heightPx < 1 ||
    !Number.isSafeInteger(widthPx * EMU_PER_PIXEL) ||
    !Number.isSafeInteger(heightPx * EMU_PER_PIXEL)
  ) {
    throw new VisualAddError('Image pixel dimensions cannot be represented as OOXML EMUs.')
  }
  const prepared = prepareDrawingForAppend(await pkg.readText(drawingPath), drawingPath)
  const xml = prepared.xml
  const from =
    `<xdr:from><xdr:col>${anchor.fromColumn}</xdr:col>` +
    `<xdr:colOff>${anchor.fromColumnOffset}</xdr:colOff>` +
    `<xdr:row>${anchor.fromRow}</xdr:row><xdr:rowOff>${anchor.fromRowOffset}</xdr:rowOff></xdr:from>`
  const element = rewriteDrawingFragment(
    '<xdr:oneCellAnchor>' +
      from +
      `<xdr:ext cx="${widthPx * EMU_PER_PIXEL}" cy="${heightPx * EMU_PER_PIXEL}"/>` +
      pictureXml(nextShapeId(xml), imageRelId, visualId) +
      '<xdr:clientData/>' +
      '</xdr:oneCellAnchor>',
    prepared.prefixes,
  )
  pkg.write(
    drawingPath,
    appendAndVerifyDrawingAnchor(prepared, element, 'oneCellAnchor', drawingPath),
  )
}

interface DrawingPrefixes {
  readonly drawing: string
  readonly main: string
  readonly relationships: string
}

function prepareDrawingForAppend(
  sourceXml: string,
  drawingPath: string,
): {
  xml: string
  document: ParsedNamespacedXmlDocument
  prefixes: DrawingPrefixes
} {
  let document = parseNamespacedXmlDocument(sourceXml, drawingPath)
  const root = document.root
  if (root.namespaceUri !== SPREADSHEET_DRAWING_NS || root.localName !== 'wsDr') {
    throw new VisualAddError(`${drawingPath} is not a spreadsheet drawing part.`)
  }
  const usedPrefixes = new Set(root.namespaceDeclarations.map((declaration) => declaration.prefix))
  const prefixFor = (namespaceUri: string, preferred: string): string => {
    const existing = root.namespaceDeclarations.find(
      (declaration) => declaration.uri === namespaceUri && declaration.prefix.length > 0,
    )?.prefix
    if (existing !== undefined) return existing
    let candidate = preferred
    let suffix = 1
    while (usedPrefixes.has(candidate)) candidate = `cata${preferred.toUpperCase()}${suffix++}`
    usedPrefixes.add(candidate)
    return candidate
  }
  const prefixes: DrawingPrefixes = {
    drawing: root.prefix,
    main: prefixFor(DRAWING_MAIN_NS, 'a'),
    relationships: prefixFor(OFFICE_REL_NS, 'r'),
  }
  assertNoDrawingPrefixShadow(root, prefixes, drawingPath)
  const additions: string[] = []
  for (const [prefix, uri] of [
    [prefixes.main, DRAWING_MAIN_NS],
    [prefixes.relationships, OFFICE_REL_NS],
  ] as const) {
    if (!root.namespaceDeclarations.some((declaration) => declaration.prefix === prefix)) {
      additions.push(` xmlns:${prefix}="${uri}"`)
    }
  }
  let xml = sourceXml
  if (additions.length > 0) {
    xml = injectRootStartTagAttributes(xml, document.rootSource, additions.join(''), drawingPath)
    document = parseNamespacedXmlDocument(xml, drawingPath)
  }
  assertDrawingRootBindings(document.root, prefixes, drawingPath)
  return { xml, document, prefixes }
}

function assertDrawingRootBindings(
  root: NamespacedXmlElement,
  prefixes: DrawingPrefixes,
  drawingPath: string,
): void {
  for (const [prefix, namespaceUri] of [
    [prefixes.drawing, SPREADSHEET_DRAWING_NS],
    [prefixes.main, DRAWING_MAIN_NS],
    [prefixes.relationships, OFFICE_REL_NS],
  ] as const) {
    const binding = root.namespaceDeclarations.find(
      (declaration) => declaration.prefix === prefix,
    )?.uri
    if (binding !== namespaceUri) {
      throw new VisualAddError(`${drawingPath} has an invalid parsed drawing root binding.`)
    }
  }
}

function appendAndVerifyDrawingAnchor(
  prepared: {
    readonly xml: string
    readonly document: ParsedNamespacedXmlDocument
    readonly prefixes: DrawingPrefixes
  },
  element: string,
  expectedLocalName: 'oneCellAnchor' | 'twoCellAnchor',
  drawingPath: string,
): string {
  const patched = appendXmlRootChild(
    prepared.xml,
    prepared.document.rootSource,
    element,
    drawingPath,
  )
  const verified = parseNamespacedXmlDocument(patched, drawingPath)
  const anchor = verified.root.children[verified.root.children.length - 1]
  if (
    anchor === undefined ||
    anchor.localName !== expectedLocalName ||
    anchor.namespaceUri !== SPREADSHEET_DRAWING_NS ||
    anchor.prefix !== prepared.prefixes.drawing
  ) {
    throw new VisualAddError(`${drawingPath} did not append a drawing anchor as a root child.`)
  }
  const pending = [anchor]
  while (pending.length > 0) {
    const current = pending.pop()!
    if (
      (current.prefix === prepared.prefixes.drawing &&
        current.namespaceUri !== SPREADSHEET_DRAWING_NS) ||
      (current.prefix === prepared.prefixes.main && current.namespaceUri !== DRAWING_MAIN_NS) ||
      current.attributes.some(
        (attribute) =>
          ((current.localName === 'chart' && attribute.localName === 'id') ||
            (current.localName === 'blip' && attribute.localName === 'embed')) &&
          attribute.namespaceUri !== OFFICE_REL_NS,
      )
    ) {
      throw new VisualAddError(`${drawingPath} appended an anchor with invalid namespaces.`)
    }
    pending.push(...current.children)
  }
  return patched
}

function assertNoDrawingPrefixShadow(
  root: NamespacedXmlElement,
  prefixes: DrawingPrefixes,
  drawingPath: string,
): void {
  const expected = new Map([
    [prefixes.drawing, SPREADSHEET_DRAWING_NS],
    [prefixes.main, DRAWING_MAIN_NS],
    [prefixes.relationships, OFFICE_REL_NS],
  ])
  const pending = [...root.children]
  while (pending.length > 0) {
    const element = pending.pop()!
    for (const declaration of element.namespaceDeclarations) {
      const expectedUri = expected.get(declaration.prefix)
      if (expectedUri !== undefined && declaration.uri !== expectedUri) {
        throw new VisualAddError(`${drawingPath} shadows a required drawing namespace prefix.`)
      }
    }
    pending.push(...element.children)
  }
}

function rewriteDrawingFragment(fragment: string, prefixes: DrawingPrefixes): string {
  const drawingPrefix = prefixes.drawing.length === 0 ? '' : `${prefixes.drawing}:`
  return fragment
    .replace(/(<\/?)(?:xdr):/g, `$1${drawingPrefix}`)
    .replace(/(<\/?)(?:a):/g, `$1${prefixes.main}:`)
    .replace(/\bxmlns:r=/g, `xmlns:${prefixes.relationships}=`)
    .replace(/\br:/g, `${prefixes.relationships}:`)
}

function chartFrameXml(shapeId: number, chartRelId: string, drawingId?: string): string {
  const name = drawingId === undefined ? `Chart ${shapeId}` : drawingId
  return (
    '<xdr:graphicFrame macro="">' +
    '<xdr:nvGraphicFramePr>' +
    `<xdr:cNvPr id="${shapeId}" name="${escapeXmlAttribute(name)}"/>` +
    '<xdr:cNvGraphicFramePr/>' +
    '</xdr:nvGraphicFramePr>' +
    '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
    '<a:graphic>' +
    '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
    '<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"' +
    ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
    ` r:id="${escapeXmlAttribute(chartRelId)}"/>` +
    '</a:graphicData>' +
    '</a:graphic>' +
    '</xdr:graphicFrame>'
  )
}

function pictureXml(shapeId: number, imageRelId: string, visualId?: string): string {
  const name = visualId === undefined ? `Picture ${shapeId}` : `Cata Image ${visualId}`
  return (
    '<xdr:pic>' +
    '<xdr:nvPicPr>' +
    `<xdr:cNvPr id="${shapeId}" name="${escapeXmlAttribute(name)}"/>` +
    '<xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr>' +
    '</xdr:nvPicPr>' +
    '<xdr:blipFill>' +
    '<a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
    ` r:embed="${escapeXmlAttribute(imageRelId)}"/>` +
    '<a:stretch><a:fillRect/></a:stretch>' +
    '</xdr:blipFill>' +
    '<xdr:spPr>' +
    '<a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
    '</xdr:spPr>' +
    '</xdr:pic>'
  )
}

function shapeXml(shapeId: number, shape: ShapeAdd): string {
  const name = shape.isTextBox ? `TextBox ${shapeId}` : `Shape ${shapeId}`
  const fill = shape.fillColor
    ? `<a:solidFill><a:srgbClr val="${shape.fillColor.slice(1).toUpperCase()}"/></a:solidFill>`
    : '<a:noFill/>'
  const outline = shape.isTextBox
    ? '<a:ln w="9525"><a:solidFill><a:srgbClr val="808080"/></a:solidFill></a:ln>'
    : ''
  const body =
    shape.text !== undefined || shape.isTextBox
      ? '<xdr:txBody><a:bodyPr wrap="square" rtlCol="0"/><a:lstStyle/>' +
        `<a:p><a:r><a:t>${escapeXmlText(shape.text ?? '')}</a:t></a:r></a:p></xdr:txBody>`
      : ''
  return (
    '<xdr:sp macro="" textlink="">' +
    '<xdr:nvSpPr>' +
    `<xdr:cNvPr id="${shapeId}" name="${escapeXmlAttribute(name)}"/>` +
    `<xdr:cNvSpPr${shape.isTextBox ? ' txBox="1"' : ''}/>` +
    '</xdr:nvSpPr>' +
    '<xdr:spPr>' +
    '<a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm>' +
    `<a:prstGeom prst="${escapeXmlAttribute(shape.shapeType)}"><a:avLst/></a:prstGeom>` +
    fill +
    outline +
    '</xdr:spPr>' +
    body +
    '</xdr:sp>'
  )
}

function nextShapeId(drawingXml: string): number {
  const observed = new Set<string>()
  for (const match of drawingXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?cNvPr\b[^>]*\/?>/g)) {
    const raw = relationshipAttribute(match[0], 'id')
    if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) {
      throw new VisualAddError('Drawing contains a malformed cNvPr shape id.')
    }
    const canonical = canonicalPositiveInteger(raw)
    const numeric = Number(canonical)
    if (!Number.isSafeInteger(numeric) || numeric > 100_000) {
      throw new VisualAddError('Drawing cNvPr shape id is outside the bounded range.')
    }
    if (observed.has(canonical)) {
      throw new VisualAddError(`Drawing contains duplicate cNvPr shape id ${canonical}.`)
    }
    observed.add(canonical)
  }
  const used = new Set<string>(['1', ...observed])
  for (let candidate = 2; candidate <= 100_000; candidate += 1) {
    if (!used.has(String(candidate))) return candidate
  }
  throw new VisualAddError('Drawing has no available bounded shape id.')
}

// ---- chart XML ----

const LEGEND_POSITIONS: Record<string, string> = {
  right: 'r',
  bottom: 'b',
  top: 't',
  left: 'l',
}

const DLBL_POSITIONS: Record<NonNullable<ChartAdd['dataLabelPosition']>, string> = {
  center: 'ctr',
  'inside-end': 'inEnd',
  'outside-end': 'outEnd',
}

/// Office theme accent cycle — same order as the renderer's chartColors, so
/// Excel opens a new chart with the colors the canvas showed.
const OFFICE_PALETTE = [
  '4472C4',
  'ED7D31',
  'A5A5A5',
  'FFC000',
  '5B9BD5',
  '70AD47',
  '264478',
  '9E480E',
  '636363',
  '997300',
] as const

function paletteArgb(index: number): string {
  return OFFICE_PALETTE[index % OFFICE_PALETTE.length] ?? '4472C4'
}

export function buildChartXml(chart: ChartAdd): string {
  if (chart.cataType !== undefined) {
    return buildCataChartXml({
      type: chart.cataType,
      title: chart.title,
      series: chart.series,
      ...(chart.cataOptions === undefined ? {} : { options: chart.cataOptions }),
      ...(chart.cataSource === undefined ? {} : { source: chart.cataSource }),
    })
  }
  const isPieLike = chart.chartType === 'pie' || chart.chartType === 'doughnut'
  const isScatter = chart.chartType === 'scatter'
  const isCombo = chart.chartType === 'combo'
  const axCat = 100000001
  const axVal = 100000002
  // Combo secondary pair: hidden category axis + right value axis.
  const axCat2 = 100000003
  const axVal2 = 100000004
  const seriesXml = chart.series
    .map((series, index) =>
      isScatter
        ? buildScatterSeriesXml(series, index)
        : buildSeriesXml(series, index, chart.chartType),
    )
    .join('')
  const wantsLabelDetail =
    chart.dataLabelPosition !== undefined || chart.dataLabelFormat !== undefined
  // 'none' beats a position/format sent in the same call; detail without a
  // mode implies value labels (mirrors the edit-side default).
  const dLbls =
    chart.dataLabels === 'none' || (chart.dataLabels === undefined && !wantsLabelDetail)
      ? ''
      : dataLabelsXml(chart.dataLabels ?? 'value', chart.dataLabelPosition, chart.dataLabelFormat)
  // Pie-likes have no axes: their titles are ignored.
  const catTitle =
    chart.axisTitles?.category === undefined ? '' : axisTitleXml(chart.axisTitles.category)
  const valTitle = chart.axisTitles?.value === undefined ? '' : axisTitleXml(chart.axisTitles.value)
  // CT_Scaling order: orientation, max, min.
  const valScaling =
    '<c:scaling><c:orientation val="minMax"/>' +
    (chart.valueAxis?.max === undefined ? '' : `<c:max val="${chart.valueAxis.max}"/>`) +
    (chart.valueAxis?.min === undefined ? '' : `<c:min val="${chart.valueAxis.min}"/>`) +
    '</c:scaling>'
  const gridlines = chart.gridlines === true ? '<c:majorGridlines/>' : ''
  const gapWidth =
    chart.gapWidthPct !== undefined &&
    (chart.chartType === 'column' || chart.chartType === 'bar' || chart.chartType === 'combo')
      ? `<c:gapWidth val="${chart.gapWidthPct}"/>`
      : ''
  // Stacked bars overlap fully, matching what Excel writes.
  const overlap =
    (chart.chartType === 'column' || chart.chartType === 'bar') &&
    (chart.grouping === 'stacked' || chart.grouping === 'percentStacked')
      ? '<c:overlap val="100"/>'
      : ''
  // Bars ride the primary axes, the line rides a secondary right value axis
  // plus a hidden category axis — PowerPoint's combo-with-secondary shape
  // (mirrors pptx-engine chart-insert).
  const comboPlot = (): string => {
    const lineCount = chart.series.length >= 2 ? 1 : 0
    const barEnd = chart.series.length - lineCount
    const barSers = chart.series
      .slice(0, barEnd)
      .map((series, index) => buildSeriesXml(series, index, 'column'))
      .join('')
    const lineSers = chart.series
      .slice(barEnd)
      .map((series, index) => buildSeriesXml(series, barEnd + index, 'line'))
      .join('')
    return (
      '<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>' +
      `${barSers}${dLbls}${gapWidth}<c:axId val="${axCat}"/><c:axId val="${axVal}"/></c:barChart>` +
      (lineSers
        ? '<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>' +
          `${lineSers}<c:marker val="1"/><c:axId val="${axCat2}"/><c:axId val="${axVal2}"/></c:lineChart>`
        : '') +
      `<c:catAx><c:axId val="${axCat}"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
      `<c:delete val="0"/><c:axPos val="b"/>${catTitle}<c:crossAx val="${axVal}"/></c:catAx>` +
      `<c:valAx><c:axId val="${axVal}"/>${valScaling}` +
      `<c:delete val="0"/><c:axPos val="l"/>${gridlines}${valTitle}<c:crossAx val="${axCat}"/></c:valAx>` +
      (lineSers
        ? `<c:valAx><c:axId val="${axVal2}"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
          `<c:delete val="0"/><c:axPos val="r"/><c:crossAx val="${axCat2}"/><c:crosses val="max"/></c:valAx>` +
          `<c:catAx><c:axId val="${axCat2}"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
          `<c:delete val="1"/><c:axPos val="b"/><c:crossAx val="${axVal2}"/></c:catAx>`
        : '')
    )
  }
  const plot = isCombo
    ? comboPlot()
    : isPieLike
      ? chart.chartType === 'doughnut'
        ? `<c:doughnutChart><c:varyColors val="1"/>${seriesXml}${dLbls}<c:holeSize val="${chart.holeSizePct ?? 50}"/></c:doughnutChart>`
        : `<c:pieChart><c:varyColors val="1"/>${seriesXml}${dLbls}</c:pieChart>`
      : isScatter
        ? /// XY scatter plots against two value axes (X on bottom, Y on left)
          /// instead of the category + value pair the other plots use.
          `<c:scatterChart><c:scatterStyle val="lineMarker"/>${seriesXml}${dLbls}` +
          `<c:axId val="${axCat}"/><c:axId val="${axVal}"/>` +
          '</c:scatterChart>' +
          `<c:valAx><c:axId val="${axCat}"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
          `<c:delete val="0"/><c:axPos val="b"/>${catTitle}<c:crossAx val="${axVal}"/></c:valAx>` +
          `<c:valAx><c:axId val="${axVal}"/>${valScaling}` +
          `<c:delete val="0"/><c:axPos val="l"/>${gridlines}${valTitle}<c:crossAx val="${axCat}"/></c:valAx>`
        : `${plotOpenTag(chart.chartType, chart.grouping)}${seriesXml}${dLbls}${gapWidth}${overlap}` +
          `<c:axId val="${axCat}"/><c:axId val="${axVal}"/>` +
          `${plotCloseTag(chart.chartType)}` +
          `<c:catAx><c:axId val="${axCat}"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
          `<c:delete val="0"/><c:axPos val="b"/>${catTitle}<c:crossAx val="${axVal}"/></c:catAx>` +
          `<c:valAx><c:axId val="${axVal}"/>${valScaling}` +
          `<c:delete val="0"/><c:axPos val="l"/>${gridlines}${valTitle}<c:crossAx val="${axCat}"/></c:valAx>`
  const legend =
    chart.legend !== undefined
      ? chart.legend === 'none'
        ? ''
        : `<c:legend><c:legendPos val="${LEGEND_POSITIONS[chart.legend]}"/><c:overlay val="0"/></c:legend>`
      : chart.series.length > 1 || isPieLike
        ? '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>'
        : ''
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"' +
    ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
    ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<c:chart>' +
    '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r>' +
    `<a:t>${escapeXmlText(chart.title)}</a:t>` +
    '</a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>' +
    '<c:autoTitleDeleted val="0"/>' +
    `<c:plotArea><c:layout/>${plot}</c:plotArea>` +
    legend +
    '<c:plotVisOnly val="1"/>' +
    '</c:chart>' +
    '</c:chartSpace>'
  )
}

/// Same flag set xlsx-chart.ts writes, so later edits recognize the element.
/// CT_DLbls order: numFmt, spPr, txPr, dLblPos, show*.
function dataLabelsXml(
  mode: 'value' | 'percent' | 'category-percent',
  position?: ChartAdd['dataLabelPosition'],
  format?: string | undefined,
): string {
  const showValue = mode === 'value'
  const showCategory = mode === 'category-percent'
  const showPercent = mode === 'percent' || mode === 'category-percent'
  return (
    '<c:dLbls>' +
    (format === undefined
      ? ''
      : `<c:numFmt formatCode="${escapeXmlAttribute(format)}" sourceLinked="0"/>`) +
    (position === undefined ? '' : `<c:dLblPos val="${DLBL_POSITIONS[position]}"/>`) +
    '<c:showLegendKey val="0"/>' +
    `<c:showVal val="${showValue ? '1' : '0'}"/>` +
    `<c:showCatName val="${showCategory ? '1' : '0'}"/>` +
    '<c:showSerName val="0"/>' +
    `<c:showPercent val="${showPercent ? '1' : '0'}"/>` +
    '<c:showBubbleSize val="0"/></c:dLbls>'
  )
}

function axisTitleXml(text: string): string {
  return (
    '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r>' +
    `<a:t>${escapeXmlText(text)}</a:t>` +
    '</a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>'
  )
}

function plotOpenTag(chartType: ChartAdd['chartType'], grouping?: ChartAdd['grouping']): string {
  const stacked = grouping === 'stacked' || grouping === 'percentStacked' ? grouping : undefined
  if (chartType === 'line')
    return `<c:lineChart><c:grouping val="${stacked ?? 'standard'}"/><c:varyColors val="0"/>`
  if (chartType === 'area')
    return `<c:areaChart><c:grouping val="${stacked ?? 'standard'}"/><c:varyColors val="0"/>`
  if (chartType === 'radar')
    return '<c:radarChart><c:radarStyle val="marker"/><c:varyColors val="0"/>'
  return (
    `<c:barChart><c:barDir val="${chartType === 'bar' ? 'bar' : 'col'}"/>` +
    `<c:grouping val="${stacked ?? 'clustered'}"/><c:varyColors val="0"/>`
  )
}

function plotCloseTag(chartType: ChartAdd['chartType']): string {
  if (chartType === 'line') return '</c:lineChart>'
  if (chartType === 'area') return '</c:areaChart>'
  if (chartType === 'radar') return '</c:radarChart>'
  return '</c:barChart>'
}

function buildSeriesXml(
  series: ChartAddSeries,
  index: number,
  chartType: ChartAdd['chartType'],
): string {
  const categories = series.categories.slice(0, series.values.length)
  const cat =
    categories.length === 0
      ? ''
      : '<c:cat>' +
        (series.categoriesRef
          ? `<c:strRef><c:f>${escapeXmlText(series.categoriesRef)}</c:f>` +
            `<c:strCache>${pointCount(categories.length)}${strPoints(categories)}</c:strCache></c:strRef>`
          : `<c:strLit>${pointCount(categories.length)}${strPoints(categories)}</c:strLit>`) +
        '</c:cat>'
  const val =
    '<c:val>' +
    (series.valuesRef
      ? `<c:numRef><c:f>${escapeXmlText(series.valuesRef)}</c:f>` +
        `<c:numCache><c:formatCode>General</c:formatCode>` +
        `${pointCount(series.values.length)}${numPoints(series.values)}</c:numCache></c:numRef>`
      : `<c:numLit>${pointCount(series.values.length)}${numPoints(series.values)}</c:numLit>`) +
    '</c:val>'
  const isPieLike = chartType === 'pie' || chartType === 'doughnut'
  const isLineLike = chartType === 'line' || chartType === 'radar'
  // Pie-likes color per slice (dPt) like the renderer; the ser-level spPr
  // only appears when explicitly asked for.
  const spPr = isPieLike
    ? seriesColorXml(series.color, false)
    : seriesColorXml(series.color ?? `#${paletteArgb(index)}`, isLineLike)
  return (
    '<c:ser>' +
    `<c:idx val="${index}"/><c:order val="${index}"/>` +
    `<c:tx><c:v>${escapeXmlText(series.name)}</c:v></c:tx>` +
    spPr +
    // CT_PieSer only: explosion sits after spPr, before dPt.
    (isPieLike && series.explosionPct !== undefined
      ? `<c:explosion val="${series.explosionPct}"/>`
      : '') +
    (chartType === 'line' ? '<c:marker><c:symbol val="none"/></c:marker>' : '') +
    (chartType === 'radar' ? '<c:marker><c:symbol val="circle"/></c:marker>' : '') +
    dataPointsXml(isPieLike ? sliceColors(series) : series.pointColors, series.pointExplosions) +
    cat +
    val +
    '</c:ser>'
  )
}

/// Line-drawn plots color the stroke (a:ln); the rest fill the shape.
function seriesColorXml(color: string | undefined, stroke: boolean): string {
  if (color === undefined) return ''
  const fill = `<a:solidFill><a:srgbClr val="${color.slice(1).toUpperCase()}"/></a:solidFill>`
  return stroke ? `<c:spPr><a:ln>${fill}</a:ln></c:spPr>` : `<c:spPr>${fill}</c:spPr>`
}

/// Every slice gets a fill: explicit pointColors win, the Office palette
/// cycles underneath (same order as the renderer's pieSliceColor).
function sliceColors(series: ChartAddSeries): Readonly<Record<string, string>> {
  return Object.fromEntries(
    series.values.map((_, idx) => [
      String(idx),
      series.pointColors?.[idx] ?? `#${paletteArgb(idx)}`,
    ]),
  )
}

/// dPt entries in ascending idx order; a same-idx color and explosion share
/// one dPt (CT_DPt order: idx, bubble3D, explosion, spPr).
function dataPointsXml(
  pointColors: ChartAddSeries['pointColors'],
  pointExplosions: ChartAddSeries['pointExplosions'],
): string {
  const indices = [
    ...new Set(
      [...Object.keys(pointColors ?? {}), ...Object.keys(pointExplosions ?? {})].map(Number),
    ),
  ].sort((a, b) => a - b)
  return indices
    .map((idx) => {
      const color = pointColors?.[idx]
      const explosion = pointExplosions?.[idx]
      return (
        `<c:dPt><c:idx val="${idx}"/><c:bubble3D val="0"/>` +
        (explosion === undefined ? '' : `<c:explosion val="${explosion}"/>`) +
        (color === undefined
          ? ''
          : `<c:spPr><a:solidFill><a:srgbClr val="${color.slice(1).toUpperCase()}"/></a:solidFill></c:spPr>`) +
        '</c:dPt>'
      )
    })
    .join('')
}

/// Scatter series plot X/Y number pairs (`c:xVal` + `c:yVal`) rather than
/// category + value. Categories become the X values when they are all
/// numeric; otherwise ordinals 0,1,2,… stand in.
function buildScatterSeriesXml(series: ChartAddSeries, index: number): string {
  const categories = series.categories.slice(0, series.values.length)
  const numericCategories = categories.map((value) => Number(value))
  const categoriesAreNumeric =
    categories.length === series.values.length &&
    categories.length > 0 &&
    numericCategories.every((value) => Number.isFinite(value))
  const xValues = categoriesAreNumeric ? numericCategories : series.values.map((_, i) => i)
  const xVal =
    '<c:xVal>' +
    (categoriesAreNumeric && series.categoriesRef
      ? `<c:numRef><c:f>${escapeXmlText(series.categoriesRef)}</c:f>` +
        `<c:numCache><c:formatCode>General</c:formatCode>` +
        `${pointCount(xValues.length)}${numPoints(xValues)}</c:numCache></c:numRef>`
      : `<c:numLit>${pointCount(xValues.length)}${numPoints(xValues)}</c:numLit>`) +
    '</c:xVal>'
  const yVal =
    '<c:yVal>' +
    (series.valuesRef
      ? `<c:numRef><c:f>${escapeXmlText(series.valuesRef)}</c:f>` +
        `<c:numCache><c:formatCode>General</c:formatCode>` +
        `${pointCount(series.values.length)}${numPoints(series.values)}</c:numCache></c:numRef>`
      : `<c:numLit>${pointCount(series.values.length)}${numPoints(series.values)}</c:numLit>`) +
    '</c:yVal>'
  return (
    '<c:ser>' +
    `<c:idx val="${index}"/><c:order val="${index}"/>` +
    `<c:tx><c:v>${escapeXmlText(series.name)}</c:v></c:tx>` +
    seriesColorXml(series.color ?? `#${paletteArgb(index)}`, true) +
    dataPointsXml(series.pointColors, series.pointExplosions) +
    xVal +
    yVal +
    '</c:ser>'
  )
}

function pointCount(count: number): string {
  return `<c:ptCount val="${count}"/>`
}

function strPoints(values: readonly string[]): string {
  return values
    .map((value, i) => `<c:pt idx="${i}"><c:v>${escapeXmlText(value)}</c:v></c:pt>`)
    .join('')
}

function numPoints(values: readonly number[]): string {
  return values.map((value, i) => `<c:pt idx="${i}"><c:v>${String(value)}</c:v></c:pt>`).join('')
}

// ---- package plumbing ----

/// Next free `<prefix>N<suffix>` path, scanning current entries (including
/// entries added earlier in this same plan).
export async function allocatePartPath(
  pkg: MutablePackage,
  prefix: string,
  suffix: string,
): Promise<string> {
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escapedSuffix = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`^${escapedPrefix}(\\d+)${escapedSuffix}$`)
  const used = new Set<string>()
  for (const path of await pkg.paths()) {
    const match = pattern.exec(path)
    if (match?.[1] !== undefined) used.add(canonicalPositiveInteger(match[1]))
  }
  for (let candidate = 1; candidate <= 100_000; candidate += 1) {
    if (!used.has(String(candidate))) return `${prefix}${candidate}${suffix}`
  }
  throw new VisualAddError(`No available bounded part name for ${prefix}N${suffix}.`)
}

export function relsPathFor(partPath: string): string {
  const slash = partPath.lastIndexOf('/')
  return `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`
}

/// Relative target from one part to another (e.g. worksheet → ../drawings/…).
export function relativeTarget(fromPart: string, toPart: string): string {
  const fromDir = fromPart.split('/').slice(0, -1)
  const toSegments = toPart.split('/')
  let common = 0
  while (
    common < fromDir.length &&
    common < toSegments.length - 1 &&
    fromDir[common] === toSegments[common]
  ) {
    common += 1
  }
  const ups = fromDir.length - common
  return `${'../'.repeat(ups)}${toSegments.slice(common).join('/')}`
}

export function resolveRelTarget(fromPart: string, target: string): string {
  if (
    target.length === 0 ||
    target.includes('\\') ||
    target.startsWith('//') ||
    /^[a-z][a-z0-9+.-]*:/i.test(target.replace(/^\//, '')) ||
    /[?#]/.test(target)
  ) {
    throw new VisualAddError('unsafe drawing relationship target')
  }
  // A single leading slash is an OOXML package-root reference, not a local
  // filesystem path. Callers still validate the expected ZIP directory/entry.
  const base = target.startsWith('/') ? [] : fromPart.split('/').slice(0, -1)
  for (const segment of target.split('/')) {
    if (segment === '..') {
      if (base.length === 0) throw new VisualAddError('unsafe drawing relationship target')
      base.pop()
    } else if (segment !== '.' && segment !== '') base.push(segment)
  }
  if (base.length === 0) throw new VisualAddError('unsafe drawing relationship target')
  return base.join('/')
}

/// Adds a relationship (creating the rels part when missing); returns its id.
export async function appendRelationship(
  pkg: MutablePackage,
  relsPath: string,
  type: string,
  target: string,
): Promise<string> {
  const exists = await pkg.has(relsPath)
  const xml = exists
    ? await pkg.readText(relsPath)
    : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '</Relationships>'
  const parsed = parseRelationshipsPart(xml, relsPath)
  const usedIds = new Set(parsed.relationships.map((relationship) => relationship.id))
  let numericId = 1
  while (usedIds.has(`rId${numericId}`)) numericId += 1
  const id = `rId${numericId}`
  const element =
    `<${parsed.relationshipQualifiedName} Id="${id}" Type="${escapeXmlAttribute(type)}" ` +
    `Target="${escapeXmlAttribute(target)}"/>`
  const patched = appendXmlRootChild(xml, parsed.rootSource, element, relsPath)
  const verified = parseRelationshipsPart(patched, relsPath).relationships.find(
    (relationship) => relationship.id === id,
  )
  if (verified?.type !== type || verified.target !== target) {
    throw new VisualAddError(`${relsPath} did not append a relationship as a root child.`)
  }
  if (exists) pkg.write(relsPath, patched)
  else pkg.add(relsPath, patched)
  return id
}

function relationshipAttribute(element: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])(.*?)\\1`).exec(element)?.[2]
}

function canonicalPositiveInteger(value: string): string {
  const canonical = value.replace(/^0+(?=\d)/, '')
  return canonical === '0' ? '0' : canonical
}

/// Media extensions register as package-wide Defaults rather than per-part Overrides.
async function registerContentTypeDefault(
  pkg: MutablePackage,
  extension: string,
  contentType: string,
  touchedEntries: Set<string>,
): Promise<void> {
  const path = '[Content_Types].xml'
  const xml = await pkg.readText(path)
  const registrations = parseContentTypesStrict(xml)
  const existing = registrations.defaults.get(extension.toLocaleLowerCase('en-US'))
  if (existing !== undefined) {
    if (existing !== contentType) {
      throw new VisualAddError(`[Content_Types].xml conflicts for extension ${extension}.`)
    }
    return
  }
  const element =
    `<${registrations.registrationQualifiedPrefix}Default Extension="${escapeXmlAttribute(extension)}" ` +
    `ContentType="${escapeXmlAttribute(contentType)}"/>`
  const patched = appendXmlRootChild(xml, registrations.rootSource, element, path)
  if (
    parseContentTypesStrict(patched).defaults.get(extension.toLocaleLowerCase('en-US')) !==
    contentType
  ) {
    throw new VisualAddError(`${path} did not append a Default as a root child.`)
  }
  pkg.write(path, patched)
  touchedEntries.add(path)
}

export async function registerContentTypeOverride(
  pkg: MutablePackage,
  partPath: string,
  contentType: string,
  touchedEntries: Set<string>,
): Promise<void> {
  const path = '[Content_Types].xml'
  const xml = await pkg.readText(path)
  const partName = `/${partPath}`
  const registrations = parseContentTypesStrict(xml)
  const existing = registrations.overrides.get(partName)
  if (existing !== undefined) {
    if (existing !== contentType) {
      throw new VisualAddError(`[Content_Types].xml conflicts for part ${partName}.`)
    }
    return
  }
  const element =
    `<${registrations.registrationQualifiedPrefix}Override PartName="${escapeXmlAttribute(partName)}" ` +
    `ContentType="${escapeXmlAttribute(contentType)}"/>`
  const patched = appendXmlRootChild(xml, registrations.rootSource, element, path)
  if (parseContentTypesStrict(patched).overrides.get(partName) !== contentType) {
    throw new VisualAddError(`${path} did not append an Override as a root child.`)
  }
  pkg.write(path, patched)
  touchedEntries.add(path)
}

function escapeXmlText(input: string): string {
  return input.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeXmlAttribute(input: string): string {
  return escapeXmlText(input).replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}
