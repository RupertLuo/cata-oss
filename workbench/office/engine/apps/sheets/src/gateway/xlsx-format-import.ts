import type {
  CellBorderState,
  CellFormatState,
  InheritedCellFormatState,
  SheetFormatInheritanceState,
} from '../domain/workbook.types'
import { OOXML_BUILTIN_NUMBER_FORMATS } from './xlsx-number-formats'

export interface ImportedSheetFormats {
  readonly styles?: Readonly<Record<string, CellFormatState>> | undefined
  readonly cellBorders?: Readonly<Record<string, CellBorderState>> | undefined
  readonly formatInheritance?: SheetFormatInheritanceState | undefined
}

export type DefaultFontOpaqueProperty =
  'bold' | 'italic' | 'underline' | 'strikethrough' | 'fontFamily' | 'fontSize' | 'fontColor'

export interface DefaultCellFormatSafety {
  readonly xfOpaque: boolean
  readonly fontRootOpaque: boolean
  readonly fontOpaqueProperties: ReadonlySet<DefaultFontOpaqueProperty>
  readonly fontOtherOpaque: boolean
  readonly fillOpaque: boolean
  readonly borderOpaque: boolean
  readonly numberFormatOpaque: boolean
}

interface ResolvedStyleContext {
  readonly fonts: readonly string[]
  readonly fills: readonly string[]
  readonly borders: readonly string[]
  readonly xfs: readonly string[]
  readonly themes: readonly string[]
  readonly numberFormats: ReadonlyMap<number, string>
}

function section(xml: string, tag: string): string {
  return new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1] ?? ''
}

function elements(xml: string, tag: string): string[] {
  return [
    ...xml.matchAll(new RegExp(`<${tag}\\b[^>]*/>|<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'g')),
  ].map((match) => match[0])
}

interface XmlAttributeEntry {
  readonly name: string
  readonly value: string
}

function elementAttributes(xml: string, tag: string): readonly XmlAttributeEntry[] | undefined {
  let opening = new RegExp(`^<${tag}\\b([^>]*)`).exec(xml)?.[1]
  if (opening === undefined) return undefined
  opening = opening.replace(/\/\s*$/, '')
  const result: XmlAttributeEntry[] = []
  while (opening.trim() !== '') {
    const match = /^\s+([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(opening)
    if (match === null) return undefined
    result.push({ name: match[1]!, value: match[2] ?? match[3] ?? '' })
    opening = opening.slice(match[0].length)
  }
  return result
}

function elementBody(xml: string, tag: string): string | undefined {
  if (new RegExp(`^<${tag}\\b[^>]*/>$`).test(xml)) return ''
  return new RegExp(`^<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>$`).exec(xml)?.[1]
}

function firstElement(xml: string, tag: string): string | undefined {
  return elements(xml, tag)[0]
}

function attribute(xml: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
    .exec(xml)
    ?.slice(1)
    .find((value) => value !== undefined)
}

function boolElement(xml: string, tag: string): boolean | undefined {
  const element = firstElement(xml, tag)
  if (element === undefined) return undefined
  const value = attribute(element, 'val')
  return value === '0' || value === 'false' ? false : true
}

function childValue(xml: string, tag: string): string | undefined {
  const element = firstElement(xml, tag)
  return element === undefined ? undefined : attribute(element, 'val')
}

function decodeXmlAttribute(value: string): string {
  return value
    .replace(/&#x([0-9A-Fa-f]+);/g, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#([0-9]+);/g, (_match, decimal: string) =>
      String.fromCodePoint(Number.parseInt(decimal, 10)),
    )
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function themeColors(themeXml: string | undefined): readonly string[] {
  if (themeXml === undefined) return []
  const scheme = /<(?:a:)?clrScheme\b[^>]*>([\s\S]*?)<\/(?:a:)?clrScheme>/.exec(themeXml)?.[1] ?? ''
  return [
    'dk1',
    'lt1',
    'dk2',
    'lt2',
    'accent1',
    'accent2',
    'accent3',
    'accent4',
    'accent5',
    'accent6',
    'hlink',
    'folHlink',
  ].map((tag) => {
    const body =
      new RegExp(`<(?:a:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:a:)?${tag}>`).exec(scheme)?.[1] ?? ''
    const color = /<(?:a:)?(?:srgbClr|sysClr)\b[^>]*\/>/.exec(body)?.[0] ?? ''
    return (
      (attribute(color, 'val') === 'window' || attribute(color, 'val') === 'windowText'
        ? attribute(color, 'lastClr')
        : attribute(color, 'val')
      )?.toUpperCase() ?? ''
    )
  })
}

function colorOf(xml: string, themes: readonly string[]): string | undefined {
  const rgb = attribute(xml, 'rgb')
  if (rgb !== undefined && /^(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(rgb)) {
    return (rgb.length === 6 ? `FF${rgb}` : rgb).toUpperCase()
  }
  const theme = Number(attribute(xml, 'theme'))
  if (
    Number.isSafeInteger(theme) &&
    theme >= 0 &&
    themes[theme] !== undefined &&
    themes[theme] !== ''
  ) {
    return `FF${themes[theme]}`
  }
  return undefined
}

function attributeNames(xml: string): readonly string[] {
  return [...xml.matchAll(/\b([A-Za-z][A-Za-z0-9]*)=(?:"[^"]*"|'[^']*')/g)].map(
    (match) => match[1]!,
  )
}

function colorOpaque(xml: string | undefined, themes: readonly string[]): boolean {
  if (xml === undefined) return false
  const names = attributeNames(xml)
  const rgb = attribute(xml, 'rgb')
  if (names.length === 1 && names[0] === 'rgb') {
    return rgb === undefined || !/^(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(rgb)
  }
  const rawTheme = attribute(xml, 'theme')
  if (names.length === 1 && names[0] === 'theme' && rawTheme !== undefined) {
    const theme = Number(rawTheme)
    return (
      !Number.isSafeInteger(theme) ||
      theme < 0 ||
      themes[theme] === undefined ||
      themes[theme] === ''
    )
  }
  return true
}

const BORDER_STYLES = new Set(['thin', 'medium', 'dashed', 'dotted', 'thick', 'double', 'hair'])

function resolvedBorders(border: string, themes: readonly string[]): CellBorderState | undefined {
  const result: Record<string, unknown> = {}
  for (const edge of ['top', 'bottom', 'left', 'right'] as const) {
    const element = new RegExp(`<${edge}\\b[^>]*/>|<${edge}\\b[^>]*>[\\s\\S]*?</${edge}>`).exec(
      border,
    )?.[0]
    const style = element === undefined ? undefined : attribute(element, 'style')
    if (style === undefined || !BORDER_STYLES.has(style)) continue
    const color = colorOf(/<color\b[^>]*\/>/.exec(element ?? '')?.[0] ?? '', themes) ?? 'FF000000'
    result[edge] = { style, color }
  }
  return Object.keys(result).length === 0 ? undefined : (result as CellBorderState)
}

function fillOpaque(fill: string, themes: readonly string[]): boolean {
  if (/<(?:gradientFill|extLst)\b/.test(fill)) return true
  const pattern = /<patternFill\b[^>]*\/>|<patternFill\b[^>]*>[\s\S]*?<\/patternFill>/.exec(
    fill,
  )?.[0]
  if (pattern === undefined) return fill.replace(/^<fill\b[^>]*>|<\/fill>$/g, '').trim() !== ''
  const opening = /<patternFill\b([^>]*)/.exec(pattern)?.[1] ?? ''
  if (attributeNames(opening).some((name) => name !== 'patternType')) return true
  const patternType = attribute(opening, 'patternType') ?? 'none'
  if (!['none', 'solid'].includes(patternType)) return true
  const fgColor = /<fgColor\b[^>]*\/>/.exec(pattern)?.[0]
  const bgColor = /<bgColor\b[^>]*\/>/.exec(pattern)?.[0]
  if (patternType === 'none' && (fgColor !== undefined || bgColor !== undefined)) return true
  const standardSolidBackground =
    patternType === 'solid' &&
    bgColor !== undefined &&
    attributeNames(bgColor).length === 1 &&
    attribute(bgColor, 'indexed') === '64'
  if (colorOpaque(fgColor, themes) || (!standardSolidBackground && colorOpaque(bgColor, themes))) {
    return true
  }
  const body = /<patternFill\b[^>]*>([\s\S]*?)<\/patternFill>/.exec(pattern)?.[1] ?? ''
  if (body.replace(/<(?:fgColor|bgColor)\b[^>]*\/>/g, '').trim() !== '') return true
  return patternType === 'solid' && fgColor === undefined
}

function borderOpaque(border: string, themes: readonly string[]): boolean {
  const opening = /<border\b([^>]*)/.exec(border)?.[1] ?? ''
  const borderAttributes = attributeNames(opening)
  if (
    borderAttributes.some(
      (name) =>
        !['diagonalUp', 'diagonalDown'].includes(name) ||
        !['0', 'false'].includes(attribute(opening, name) ?? ''),
    )
  )
    return true
  let body = /<border\b[^>]*>([\s\S]*?)<\/border>/.exec(border)?.[1] ?? ''
  for (const edge of ['top', 'bottom', 'left', 'right']) {
    const element = new RegExp(`<${edge}\\b[^>]*/>|<${edge}\\b[^>]*>[\\s\\S]*?</${edge}>`).exec(
      body,
    )?.[0]
    if (element === undefined) continue
    const edgeOpening = new RegExp(`<${edge}\\b([^>]*)`).exec(element)?.[1] ?? ''
    if (attributeNames(edgeOpening).some((name) => name !== 'style')) return true
    const style = attribute(edgeOpening, 'style')
    if (style !== undefined && !BORDER_STYLES.has(style)) return true
    const color = /<color\b[^>]*\/>/.exec(element)?.[0]
    if (colorOpaque(color, themes)) return true
    const edgeBody = new RegExp(`<${edge}\\b[^>]*>([\\s\\S]*?)</${edge}>`).exec(element)?.[1] ?? ''
    if (edgeBody.replace(/<color\b[^>]*\/>/g, '').trim() !== '') return true
    body = body.replace(element, '')
  }
  const diagonalElements = elements(body, 'diagonal')
  if (diagonalElements.length > 1) return true
  const diagonal = diagonalElements[0]
  if (diagonal !== undefined) {
    const diagonalOpening = /<diagonal\b([^>]*)/.exec(diagonal)?.[1] ?? ''
    const diagonalBody = /<diagonal\b[^>]*>([\s\S]*?)<\/diagonal>/.exec(diagonal)?.[1] ?? ''
    if (attributeNames(diagonalOpening).length > 0 || diagonalBody.trim() !== '') return true
    body = body.replace(diagonal, '')
  }
  return body.trim() !== ''
}

function fontOpaque(font: string, themes: readonly string[]): boolean {
  const rootAttributes = elementAttributes(font, 'font')
  let body = elementBody(font, 'font')
  if (rootAttributes === undefined || rootAttributes.length > 0 || body === undefined) return true

  const consume = (
    tag: string,
    valid: (attributes: readonly XmlAttributeEntry[], element: string) => boolean,
  ): boolean => {
    const matches = elements(body!, tag)
    if (matches.length > 1) return false
    const element = matches[0]
    if (element === undefined) return true
    const attributes = elementAttributes(element, tag)
    if (
      attributes === undefined ||
      elementBody(element, tag)?.trim() !== '' ||
      !valid(attributes, element)
    ) {
      return false
    }
    body = body!.replace(element, '')
    return true
  }
  const singleValue = (
    attributes: readonly XmlAttributeEntry[],
    valid: (value: string) => boolean,
  ): boolean =>
    attributes.length === 1 && attributes[0]!.name === 'val' && valid(attributes[0]!.value)
  const booleanProperty = (attributes: readonly XmlAttributeEntry[]): boolean =>
    attributes.length === 0 ||
    singleValue(attributes, (value) => ['0', '1', 'false', 'true'].includes(value))

  for (const tag of ['b', 'i', 'strike']) {
    if (!consume(tag, booleanProperty)) return true
  }
  if (
    !consume(
      'u',
      (attributes) =>
        attributes.length === 0 ||
        singleValue(attributes, (value) => ['none', 'single', 'double'].includes(value)),
    )
  )
    return true
  if (
    !consume('sz', (attributes) =>
      singleValue(attributes, (value) => {
        if (!/^[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?)|(?:\.[0-9]+))(?:[Ee][+-]?[0-9]+)?$/.test(value)) {
          return false
        }
        const size = Number(value)
        return Number.isFinite(size) && size > 0 && size <= 409
      }),
    )
  )
    return true
  if (
    !consume('name', (attributes) =>
      singleValue(attributes, (value) => {
        const decoded = decodeXmlAttribute(value)
        return (
          decoded.length >= 1 &&
          decoded.length <= 128 &&
          ![...decoded].some((character) => {
            const codePoint = character.codePointAt(0)!
            return codePoint <= 0x1f || codePoint === 0x7f
          })
        )
      }),
    )
  )
    return true
  if (
    !consume(
      'color',
      (attributes, element) =>
        attributes.length === 1 &&
        ['rgb', 'theme'].includes(attributes[0]!.name) &&
        !colorOpaque(element, themes),
    )
  )
    return true
  for (const [tag, valid] of [
    ['family', (value: string) => /^[0-5]$/.test(value)],
    [
      'charset',
      (value: string) => /^[0-9]+$/.test(value) && Number(value) >= 0 && Number(value) <= 255,
    ],
    ['scheme', (value: string) => ['major', 'minor', 'none'].includes(value)],
  ] as const) {
    if (!consume(tag, (attributes) => singleValue(attributes, valid))) return true
  }
  return body.trim() !== ''
}

function fontRootOpaque(font: string): boolean {
  const attributes = elementAttributes(font, 'font')
  return (
    attributes === undefined || attributes.length > 0 || elementBody(font, 'font') === undefined
  )
}

function defaultFontOpacity(
  font: string,
  themes: readonly string[],
): {
  readonly properties: ReadonlySet<DefaultFontOpaqueProperty>
  readonly other: boolean
} {
  const properties = new Set<DefaultFontOpaqueProperty>()
  let body = elementBody(font, 'font') ?? ''
  for (const [property, tag] of [
    ['bold', 'b'],
    ['italic', 'i'],
    ['underline', 'u'],
    ['strikethrough', 'strike'],
    ['fontFamily', 'name'],
    ['fontSize', 'sz'],
    ['fontColor', 'color'],
  ] as const) {
    const children = elements(body, tag)
    if (children.length > 0 && fontOpaque(`<font>${children.join('')}</font>`, themes)) {
      properties.add(property)
    }
    for (const child of children) body = body.replace(child, '')
  }
  let other = false
  for (const tag of ['family', 'charset', 'scheme']) {
    const children = elements(body, tag)
    if (children.length > 0 && fontOpaque(`<font>${children.join('')}</font>`, themes)) other = true
    for (const child of children) body = body.replace(child, '')
  }
  return { properties, other: other || body.trim() !== '' }
}

function xfStructureOpaque(xf: string): boolean {
  const xfChildren = /<xf\b[^>]*>([\s\S]*?)<\/xf>/.exec(xf)?.[1] ?? ''
  const unknownXfChild = xfChildren.replace(/<alignment\b[^>]*\/>/g, '').trim() !== ''
  const alignment = /<alignment\b[^>]*\/>/.exec(xf)?.[0] ?? ''
  const alignmentAttributes = [
    ...alignment.matchAll(/\b([A-Za-z][A-Za-z0-9]*)=(?:"[^"]*"|'[^']*')/g),
  ].map((match) => match[1]!)
  const unknownAlignment = alignmentAttributes.some(
    (name) => !['horizontal', 'vertical', 'wrapText', 'textRotation', 'indent'].includes(name),
  )
  const opening = /<xf\b([^>]*)/.exec(xf)?.[1] ?? ''
  const xfAttributes = [...opening.matchAll(/\b([A-Za-z][A-Za-z0-9]*)=(?:"[^"]*"|'[^']*')/g)].map(
    (match) => match[1]!,
  )
  const unknownXfAttribute = xfAttributes.some(
    (name) =>
      ![
        'numFmtId',
        'fontId',
        'fillId',
        'borderId',
        'xfId',
        'applyNumberFormat',
        'applyFont',
        'applyFill',
        'applyBorder',
        'applyAlignment',
        'applyProtection',
      ].includes(name),
  )
  return unknownXfChild || unknownAlignment || unknownXfAttribute
}

function xfOpaque(
  xf: string,
  font: string,
  fill: string,
  border: string,
  themes: readonly string[],
): boolean {
  return (
    xfStructureOpaque(xf) ||
    fontOpaque(font, themes) ||
    fillOpaque(fill, themes) ||
    borderOpaque(border, themes)
  )
}

function resolvedStyle(
  xfIndex: number,
  xf: string,
  fonts: readonly string[],
  fills: readonly string[],
  borders: readonly string[],
  numberFormats: ReadonlyMap<number, string>,
  themes: readonly string[],
  inherited?: 'row' | 'column',
): CellFormatState {
  const font = fonts[Number(attribute(xf, 'fontId') ?? 0)] ?? '<font/>'
  const fill = fills[Number(attribute(xf, 'fillId') ?? 0)] ?? '<fill/>'
  const border = borders[Number(attribute(xf, 'borderId') ?? 0)] ?? '<border/>'
  const alignment = /<alignment\b[^>]*\/?>(?:<\/alignment>)?/.exec(xf)?.[0] ?? ''
  const underlineElement = firstElement(font, 'u')
  const horizontal = attribute(alignment, 'horizontal')
  const vertical = attribute(alignment, 'vertical')
  const numberFormatId = Number(attribute(xf, 'numFmtId') ?? 0)
  const unresolvedNumberFormat = numberFormatId !== 0 && !numberFormats.has(numberFormatId)
  const rawRotation = attribute(alignment, 'textRotation')
  const rawIndent = attribute(alignment, 'indent')
  const result: CellFormatState = {
    ...(boolElement(font, 'b') === undefined ? {} : { bold: boolElement(font, 'b') }),
    ...(boolElement(font, 'i') === undefined ? {} : { italic: boolElement(font, 'i') }),
    ...(underlineElement === undefined
      ? {}
      : attribute(underlineElement, 'val') === 'none'
        ? { underline: false }
        : {
            underline: true,
            underlineStyle: attribute(underlineElement, 'val') === 'double' ? 'double' : 'single',
          }),
    ...(boolElement(font, 'strike') === undefined
      ? {}
      : { strikethrough: boolElement(font, 'strike') }),
    ...(childValue(font, 'name') === undefined
      ? {}
      : { fontFamily: decodeXmlAttribute(childValue(font, 'name')!) }),
    ...(childValue(font, 'sz') === undefined ? {} : { fontSize: Number(childValue(font, 'sz')) }),
    ...(colorOf(firstElement(font, 'color') ?? '', themes) === undefined
      ? {}
      : { fontColor: colorOf(firstElement(font, 'color') ?? '', themes) }),
    ...(colorOf(/<fgColor\b[^>]*\/>/.exec(fill)?.[0] ?? '', themes) === undefined
      ? {}
      : { fillColor: colorOf(/<fgColor\b[^>]*\/>/.exec(fill)?.[0] ?? '', themes) }),
    ...(numberFormats.get(numberFormatId) === undefined
      ? {}
      : { numberFormat: numberFormats.get(numberFormatId) }),
    ...(horizontal === undefined
      ? {}
      : {
          horizontalAlign:
            horizontal === 'centerContinuous'
              ? 'center_continuous'
              : (horizontal as CellFormatState['horizontalAlign']),
        }),
    ...(vertical === undefined
      ? {}
      : { verticalAlign: vertical as CellFormatState['verticalAlign'] }),
    ...(attribute(alignment, 'wrapText') === undefined
      ? {}
      : { wrapText: !['0', 'false'].includes(attribute(alignment, 'wrapText')!) }),
    ...(rawRotation === undefined
      ? {}
      : { textRotation: rawRotation === '255' ? 'vertical' : Number(rawRotation) }),
    ...(rawIndent === undefined ? {} : { indent: Number(rawIndent) }),
    persistence: {
      xfIndex,
      ...(inherited === undefined ? {} : { inherited }),
      ...(xfOpaque(xf, font, fill, border, themes) || unresolvedNumberFormat
        ? { opaque: true }
        : {}),
    },
  }
  return result
}

function resolvedStyleContext(stylesXml: string, themeXml?: string): ResolvedStyleContext {
  const numberFormats = new Map<number, string>(OOXML_BUILTIN_NUMBER_FORMATS)
  for (const entry of elements(section(stylesXml, 'numFmts'), 'numFmt')) {
    const id = Number(attribute(entry, 'numFmtId'))
    const format = attribute(entry, 'formatCode')
    if (Number.isSafeInteger(id) && format !== undefined) {
      numberFormats.set(id, decodeXmlAttribute(format))
    }
  }
  return {
    fonts: elements(section(stylesXml, 'fonts'), 'font'),
    fills: elements(section(stylesXml, 'fills'), 'fill'),
    borders: elements(section(stylesXml, 'borders'), 'border'),
    xfs: elements(section(stylesXml, 'cellXfs'), 'xf'),
    themes: themeColors(themeXml),
    numberFormats,
  }
}

export function importDefaultCellFormat(
  stylesXml: string,
  themeXml?: string,
): CellFormatState | undefined {
  const { fonts, fills, borders, xfs, themes, numberFormats } = resolvedStyleContext(
    stylesXml,
    themeXml,
  )
  const xf = xfs[0]
  return xf === undefined
    ? undefined
    : resolvedStyle(0, xf, fonts, fills, borders, numberFormats, themes)
}

export function importDefaultCellFormatSafety(
  stylesXml: string,
  themeXml?: string,
): DefaultCellFormatSafety | undefined {
  const { fonts, fills, borders, xfs, themes, numberFormats } = resolvedStyleContext(
    stylesXml,
    themeXml,
  )
  const xf = xfs[0]
  if (xf === undefined) return undefined
  const font = fonts[Number(attribute(xf, 'fontId') ?? 0)] ?? '<font/>'
  const fill = fills[Number(attribute(xf, 'fillId') ?? 0)] ?? '<fill/>'
  const border = borders[Number(attribute(xf, 'borderId') ?? 0)] ?? '<border/>'
  const numberFormatId = Number(attribute(xf, 'numFmtId') ?? 0)
  const fontOpacity = defaultFontOpacity(font, themes)
  return {
    xfOpaque: xfStructureOpaque(xf),
    fontRootOpaque: fontRootOpaque(font),
    fontOpaqueProperties: fontOpacity.properties,
    fontOtherOpaque: fontOpacity.other,
    fillOpaque: fillOpaque(fill, themes),
    borderOpaque: borderOpaque(border, themes),
    numberFormatOpaque: numberFormatId !== 0 && !numberFormats.has(numberFormatId),
  }
}

export function importResolvedSheetFormats(
  worksheetXml: string,
  stylesXml: string,
  themeXml?: string,
): ImportedSheetFormats {
  const { fonts, fills, borders, xfs, themes, numberFormats } = resolvedStyleContext(
    stylesXml,
    themeXml,
  )
  const styles: Record<string, CellFormatState> = {}
  const cellBorders: Record<string, CellBorderState> = {}
  const parseXfIndex = (raw: string, owner: string, location: string): number => {
    const index = Number(raw)
    if (!Number.isSafeInteger(index) || index < 0 || index >= xfs.length) {
      throw new Error(`invalid ${owner} style index "${raw}" at ${location}`)
    }
    return index
  }
  const rowStyles = new Map<number, number>()
  for (const row of worksheetXml.matchAll(/<row\b([^>]*?)(?:\/>|>[\s\S]*?<\/row>)/g)) {
    const rowNumber = Number(attribute(row[1] ?? '', 'r'))
    const rawStyle = attribute(row[1] ?? '', 's')
    if (Number.isSafeInteger(rowNumber) && rawStyle !== undefined) {
      rowStyles.set(rowNumber - 1, parseXfIndex(rawStyle, 'row', String(rowNumber)))
    }
  }
  const columnStyles: Array<{ min: number; max: number; style: number }> = []
  for (const column of worksheetXml.matchAll(/<col\b([^>]*?)\/>/g)) {
    const min = Number(attribute(column[1] ?? '', 'min'))
    const max = Number(attribute(column[1] ?? '', 'max'))
    const rawStyle = attribute(column[1] ?? '', 'style')
    if (Number.isSafeInteger(min) && Number.isSafeInteger(max) && min >= 1 && max >= min) {
      if (rawStyle !== undefined) {
        columnStyles.push({
          min: min - 1,
          max: max - 1,
          style: parseXfIndex(rawStyle, 'column', `${min}:${max}`),
        })
      }
    }
  }
  const inheritedFormat = (
    xfIndex: number,
    inherited: 'row' | 'column',
  ): InheritedCellFormatState => {
    const xf = xfs[xfIndex]!
    const border = resolvedBorders(
      borders[Number(attribute(xf, 'borderId') ?? 0)] ?? '<border/>',
      themes,
    )
    return {
      style: resolvedStyle(xfIndex, xf, fonts, fills, borders, numberFormats, themes, inherited),
      ...(border === undefined ? {} : { border }),
    }
  }
  const inheritedRows = Object.fromEntries(
    [...rowStyles].map(([row, xfIndex]) => [String(row), inheritedFormat(xfIndex, 'row')]),
  )
  const inheritedColumns = columnStyles.map(({ min, max, style }) => ({
    startColumn: min,
    endColumn: max,
    ...inheritedFormat(style, 'column'),
  }))
  for (const cell of worksheetXml.matchAll(/<c\b([^>]*?)(?:\/>|>[\s\S]*?<\/c>)/g)) {
    const attributes = cell[1] ?? ''
    const address = attribute(attributes, 'r')
    if (address === undefined) continue
    const coordinate = /^([A-Z]+)([1-9][0-9]*)$/.exec(address)
    if (coordinate === null) continue
    const row = Number(coordinate[2]) - 1
    let column = 0
    for (const character of coordinate[1]!) column = column * 26 + character.charCodeAt(0) - 64
    column -= 1
    const direct = attribute(attributes, 's')
    const inherited =
      direct !== undefined
        ? undefined
        : rowStyles.has(row)
          ? 'row'
          : columnStyles.some((entry) => column >= entry.min && column <= entry.max)
            ? 'column'
            : undefined
    const rawIndex =
      direct ??
      (inherited === 'row'
        ? String(rowStyles.get(row))
        : String(
            columnStyles.find((entry) => column >= entry.min && column <= entry.max)?.style ?? '',
          ))
    if (rawIndex === '') continue
    const xfIndex = parseXfIndex(rawIndex, 'cell', address)
    const xf = xfs[xfIndex]!
    styles[address] = resolvedStyle(
      xfIndex,
      xf,
      fonts,
      fills,
      borders,
      numberFormats,
      themes,
      inherited,
    )
    const border = resolvedBorders(
      borders[Number(attribute(xf, 'borderId') ?? 0)] ?? '<border/>',
      themes,
    )
    if (border !== undefined) cellBorders[address] = border
  }
  return {
    styles: Object.keys(styles).length > 0 ? styles : undefined,
    cellBorders: Object.keys(cellBorders).length > 0 ? cellBorders : undefined,
    ...(Object.keys(inheritedRows).length === 0 && inheritedColumns.length === 0
      ? {}
      : {
          formatInheritance: {
            ...(Object.keys(inheritedRows).length === 0 ? {} : { rows: inheritedRows }),
            ...(inheritedColumns.length === 0 ? {} : { columns: inheritedColumns }),
          },
        }),
  }
}
