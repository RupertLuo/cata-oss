import { posix } from 'node:path'
import JSZip from 'jszip'
import { parseAddress, parseRange, type RangeBounds } from '../domain/cell-address'

export interface NativeSortRange {
  readonly sheetName: string
  readonly bounds: RangeBounds
}

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9A-Fa-f]+);/g, (_match, digits: string) =>
      String.fromCodePoint(Number.parseInt(digits, 16)),
    )
    .replace(/&#([0-9]+);/g, (_match, digits: string) => String.fromCodePoint(Number(digits)))
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function attribute(xml: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)(?:[A-Za-z_][\\w.-]*:)?${name}\\s*=\\s*(["'])(.*?)\\1`).exec(xml)?.[2]
}

function intersects(left: RangeBounds, right: RangeBounds): boolean {
  return (
    left.startRow <= right.endRow &&
    right.startRow <= left.endRow &&
    left.startColumn <= right.endColumn &&
    right.startColumn <= left.endColumn
  )
}

function cellBounds(address: string): RangeBounds | undefined {
  try {
    const point = parseAddress(address.replaceAll('$', '').toUpperCase())
    return {
      startRow: point.row,
      endRow: point.row,
      startColumn: point.column,
      endColumn: point.column,
    }
  } catch {
    return undefined
  }
}

function references(raw: string): readonly RangeBounds[] | undefined {
  const result: RangeBounds[] = []
  for (const token of decodeXml(raw).trim().split(/\s+/)) {
    if (token === '') continue
    try {
      result.push(parseRange(token.replaceAll('$', '').toUpperCase()))
    } catch {
      return undefined
    }
  }
  return result
}

function worksheetQualifiedReferences(
  raw: string,
  sheetName: string,
): readonly RangeBounds[] | undefined {
  const value = decodeXml(raw).trim()
  if (value === '' || value.includes('[') || value.includes(']')) return undefined
  let quoted = false
  let separator = -1
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (character === "'") {
      if (quoted && value[index + 1] === "'") index += 1
      else quoted = !quoted
    } else if (character === '!' && !quoted) {
      if (separator !== -1) return undefined
      separator = index
    }
  }
  if (quoted) return undefined
  if (separator === -1) return references(value)

  const rawQualifier = value.slice(0, separator).trim()
  const address = value.slice(separator + 1).trim()
  if (rawQualifier === '' || address === '') return undefined
  let qualifier: string
  if (rawQualifier.startsWith("'") || rawQualifier.endsWith("'")) {
    if (!(rawQualifier.startsWith("'") && rawQualifier.endsWith("'"))) return undefined
    qualifier = rawQualifier.slice(1, -1).replaceAll("''", "'")
  } else {
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(rawQualifier)) return undefined
    qualifier = rawQualifier
  }
  if (qualifier === '') return undefined
  const parsed = references(address)
  if (parsed === undefined) return undefined
  return qualifier.toUpperCase() === sheetName.toUpperCase() ? parsed : []
}

function fail(sheetName: string, reason: string): never {
  throw new Error(`cannot sort range safely on sheet "${sheetName}": ${reason}`)
}

function assertReferenceSafe(
  sheetName: string,
  range: RangeBounds,
  raw: string | undefined,
  label: string,
): void {
  const parsed = raw === undefined ? undefined : references(raw)
  if (parsed === undefined) fail(sheetName, `${label} has an opaque address`)
  if (parsed.some((candidate) => intersects(range, candidate))) {
    fail(sheetName, `${label} intersects the sorted range`)
  }
}

function assertEmbeddedReferencesSafe(
  sheetName: string,
  range: RangeBounds,
  xml: string,
  label: string,
): void {
  for (const tag of xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?[A-Za-z_][\w.-]*\b([^>]*)>/g)) {
    for (const name of ['ref', 'sqref'] as const) {
      const raw = attribute(tag[1] ?? '', name)
      const parsed = raw === undefined ? undefined : references(raw)
      if (raw !== undefined && parsed === undefined) {
        fail(sheetName, `${label} has an opaque ${name}`)
      }
      if (parsed?.some((candidate) => intersects(range, candidate))) {
        fail(sheetName, `${label} intersects the sorted range`)
      }
    }
  }
  for (const textReference of xml.matchAll(
    /<(?:[A-Za-z_][\w.-]*:)?sqref\b[^>]*>([^<]*)<\/(?:[A-Za-z_][\w.-]*:)?sqref>/g,
  )) {
    const parsed = references(textReference[1] ?? '')
    if (parsed?.some((candidate) => intersects(range, candidate))) {
      fail(sheetName, `${label} intersects the sorted range`)
    }
  }
}

function assertAnchoredConstructsSafe(sheetName: string, range: RangeBounds, xml: string): void {
  for (const construct of xml.matchAll(
    /<(?:[A-Za-z_][\w.-]*:)?(oleObject)\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?\1>/g,
  )) {
    const body = construct[2] ?? ''
    const rows = [
      ...body.matchAll(/<(?:[A-Za-z_][\w.-]*:)?row\b[^>]*>([0-9]+)<\/(?:[A-Za-z_][\w.-]*:)?row>/g),
    ].map((entry) => Number(entry[1]))
    const columns = [
      ...body.matchAll(/<(?:[A-Za-z_][\w.-]*:)?col\b[^>]*>([0-9]+)<\/(?:[A-Za-z_][\w.-]*:)?col>/g),
    ].map((entry) => Number(entry[1]))
    if (rows.length === 0 || columns.length === 0) continue
    const bounds = {
      startRow: Math.min(...rows),
      endRow: Math.max(...rows),
      startColumn: Math.min(...columns),
      endColumn: Math.max(...columns),
    }
    if (intersects(range, bounds)) {
      fail(sheetName, 'OLE object intersects the sorted range')
    }
  }
}

function resolvePart(sourcePath: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  return posix.normalize(posix.join(posix.dirname(sourcePath), target))
}

function relationshipTarget(relsXml: string, id: string): string | undefined {
  for (const match of relsXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?Relationship\b[^>]*\/?\s*>/g)) {
    if (attribute(match[0], 'Id') === id) return attribute(match[0], 'Target')
  }
  return undefined
}

function relationshipDetails(
  relsXml: string,
  id: string,
): { readonly target: string; readonly type: string } | undefined {
  for (const match of relsXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?Relationship\b[^>]*\/?\s*>/g)) {
    if (attribute(match[0], 'Id') !== id) continue
    const target = attribute(match[0], 'Target')
    const type = attribute(match[0], 'Type')
    return target === undefined || type === undefined ? undefined : { target, type }
  }
  return undefined
}

function relationshipByType(relsXml: string, suffix: string): string | undefined {
  for (const match of relsXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?Relationship\b[^>]*\/?\s*>/g)) {
    if ((attribute(match[0], 'Type') ?? '').endsWith(suffix)) return attribute(match[0], 'Target')
  }
  return undefined
}

function relsPathFor(partPath: string): string {
  return posix.join(posix.dirname(partPath), '_rels', `${posix.basename(partPath)}.rels`)
}

async function workbookContext(zip: JSZip): Promise<{
  readonly path: string
  readonly xml: string
  readonly relsXml: string
}> {
  const packageRels = zip.file('_rels/.rels')
  if (packageRels === null)
    throw new Error('cannot sort range safely: package relationships are missing')
  const officeTarget = relationshipByType(await packageRels.async('string'), '/officeDocument')
  if (officeTarget === undefined) {
    throw new Error('cannot sort range safely: workbook relationship is missing')
  }
  const path = resolvePart('', officeTarget)
  const workbook = zip.file(path)
  const rels = zip.file(relsPathFor(path))
  if (workbook === null || rels === null) {
    throw new Error('cannot sort range safely: workbook parts are missing')
  }
  return { path, xml: await workbook.async('string'), relsXml: await rels.async('string') }
}

async function richSharedStringIndexes(
  zip: JSZip,
  workbook: Awaited<ReturnType<typeof workbookContext>>,
): Promise<ReadonlySet<number>> {
  const target = relationshipByType(workbook.relsXml, '/sharedStrings')
  if (target === undefined) return new Set()
  const part = zip.file(resolvePart(workbook.path, target))
  if (part === null) throw new Error('cannot sort range safely: shared strings part is missing')
  const xml = await part.async('string')
  const result = new Set<number>()
  let index = 0
  for (const match of xml.matchAll(
    /<(?:[A-Za-z_][\w.-]*:)?si\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?si>/g,
  )) {
    if (/<(?:[A-Za-z_][\w.-]*:)?r\b/.test(match[1] ?? '')) result.add(index)
    index += 1
  }
  return result
}

async function worksheetPath(
  workbook: Awaited<ReturnType<typeof workbookContext>>,
  sheetName: string,
): Promise<string> {
  let relationshipId: string | undefined
  for (const match of workbook.xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?sheet\b[^>]*\/?\s*>/g)) {
    if (decodeXml(attribute(match[0], 'name') ?? '') === sheetName) {
      relationshipId = attribute(match[0], 'id')
      break
    }
  }
  if (relationshipId === undefined) fail(sheetName, 'worksheet identity is missing')
  const target = relationshipTarget(workbook.relsXml, relationshipId)
  if (target === undefined) fail(sheetName, 'worksheet relationship is missing')
  return resolvePart(workbook.path, target)
}

function assertWorksheetXmlSafe(
  sheetName: string,
  range: RangeBounds,
  xml: string,
  richSharedStrings: ReadonlySet<number>,
): void {
  for (const match of xml.matchAll(
    /<(?:[A-Za-z_][\w.-]*:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?c>)/g,
  )) {
    const address = attribute(match[1] ?? '', 'r')
    const coordinate = address === undefined ? undefined : cellBounds(address)
    if (coordinate === undefined || !intersects(range, coordinate)) continue
    const body = match[2] ?? ''
    if (/<(?:[A-Za-z_][\w.-]*:)?f\b/.test(body))
      fail(sheetName, `formula cell ${address} intersects the sorted range`)
    if (/<(?:[A-Za-z_][\w.-]*:)?r\b/.test(body))
      fail(sheetName, `rich cell ${address} intersects the sorted range`)
    if (attribute(match[1] ?? '', 't') === 's') {
      const rawIndex = /<(?:[A-Za-z_][\w.-]*:)?v\b[^>]*>([0-9]+)<\/(?:[A-Za-z_][\w.-]*:)?v>/.exec(
        body,
      )?.[1]
      const index = rawIndex === undefined ? Number.NaN : Number(rawIndex)
      if (!Number.isSafeInteger(index)) fail(sheetName, `shared-string cell ${address} is opaque`)
      if (richSharedStrings.has(index)) {
        fail(sheetName, `rich shared-string cell ${address} intersects the sorted range`)
      }
    }
    if (/\s(?:cm|vm|ph)\s*=/.test(match[1] ?? ''))
      fail(sheetName, `opaque cell ${address} intersects the sorted range`)
  }
  for (const formula of xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?f\b([^>]*?)(?:\/>|>)/g)) {
    const ref = attribute(formula[1] ?? '', 'ref')
    if (ref === undefined) continue
    const parsed = references(ref)
    const type = attribute(formula[1] ?? '', 't') ?? 'formula'
    if (parsed === undefined) fail(sheetName, `${type} formula range is opaque`)
    if (parsed.some((candidate) => intersects(range, candidate))) {
      fail(sheetName, `${type} formula range ${decodeXml(ref)} intersects the sorted range`)
    }
  }
  for (const match of xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?row\b([^>]*?)(?:\/>|>)/g)) {
    const rawRow = attribute(match[1] ?? '', 'r')
    const row = rawRow === undefined ? Number.NaN : Number(rawRow) - 1
    if (!Number.isSafeInteger(row) || row < range.startRow || row > range.endRow) continue
    if (
      /\s(?:ht|customHeight|hidden|outlineLevel|collapsed|thickTop|thickBot|ph)\s*=/.test(
        match[1] ?? '',
      )
    ) {
      fail(sheetName, `row metadata at row ${row + 1} intersects the sorted range`)
    }
  }
  const referencedTags = [
    ['mergeCell', 'ref'],
    ['hyperlink', 'ref'],
    ['autoFilter', 'ref'],
    ['sortState', 'ref'],
    ['conditionalFormatting', 'sqref'],
    ['dataValidation', 'sqref'],
    ['protectedRange', 'sqref'],
    ['ignoredError', 'sqref'],
  ] as const
  for (const [tag, refAttribute] of referencedTags) {
    const pattern = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${tag}\\b([^>]*?)(?:\\/>|>)`, 'g')
    for (const match of xml.matchAll(pattern)) {
      assertReferenceSafe(sheetName, range, attribute(match[1] ?? '', refAttribute), tag)
    }
  }
  for (const extensionList of xml.matchAll(
    /<(?:[A-Za-z_][\w.-]*:)?extLst\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?extLst>/g,
  )) {
    assertEmbeddedReferencesSafe(sheetName, range, extensionList[1] ?? '', 'extension XML')
  }
  assertAnchoredConstructsSafe(sheetName, range, xml)
}

function assertControlPlacementSafe(
  sheetName: string,
  range: RangeBounds,
  clientData: string,
  controlPartXml: string,
): void {
  let hasPlacement = false
  const anchor =
    /<(?:[A-Za-z_][\w.-]*:)?Anchor\b[^>]*>([^<]*)<\/(?:[A-Za-z_][\w.-]*:)?Anchor>/.exec(
      clientData,
    )?.[1]
  if (anchor !== undefined) {
    const fields = decodeXml(anchor)
      .split(',')
      .map((value) => value.trim())
    if (fields.length !== 8 || fields.some((value) => !/^[0-9]+$/.test(value))) {
      fail(sheetName, 'control placement is opaque')
    }
    const values = fields.map(Number)
    if (values.some((value) => !Number.isSafeInteger(value))) {
      fail(sheetName, 'control placement is opaque')
    }
    hasPlacement = true
    const bounds = {
      startRow: Math.min(values[2]!, values[6]!),
      endRow: Math.max(values[2]!, values[6]!),
      startColumn: Math.min(values[0]!, values[4]!),
      endColumn: Math.max(values[0]!, values[4]!),
    }
    if (intersects(range, bounds)) fail(sheetName, 'control placement intersects the sorted range')
  }

  const rowText = /<(?:[A-Za-z_][\w.-]*:)?Row\b[^>]*>([^<]*)<\/(?:[A-Za-z_][\w.-]*:)?Row>/.exec(
    clientData,
  )?.[1]
  const columnText =
    /<(?:[A-Za-z_][\w.-]*:)?Column\b[^>]*>([^<]*)<\/(?:[A-Za-z_][\w.-]*:)?Column>/.exec(
      clientData,
    )?.[1]
  if (rowText !== undefined || columnText !== undefined) {
    const rawRow = rowText === undefined ? '' : decodeXml(rowText).trim()
    const rawColumn = columnText === undefined ? '' : decodeXml(columnText).trim()
    if (!/^[0-9]+$/.test(rawRow) || !/^[0-9]+$/.test(rawColumn)) {
      fail(sheetName, 'control placement is opaque')
    }
    const row = Number(rawRow)
    const column = Number(rawColumn)
    if (!Number.isSafeInteger(row) || !Number.isSafeInteger(column)) {
      fail(sheetName, 'control placement is opaque')
    }
    hasPlacement = true
    if (
      intersects(range, {
        startRow: row,
        endRow: row,
        startColumn: column,
        endColumn: column,
      })
    ) {
      fail(sheetName, 'control placement intersects the sorted range')
    }
  }

  for (const rangeText of clientData.matchAll(
    /<(?:[A-Za-z_][\w.-]*:)?Range\b[^>]*>([^<]*)<\/(?:[A-Za-z_][\w.-]*:)?Range>/g,
  )) {
    const parsed = references(rangeText[1] ?? '')
    if (parsed === undefined) fail(sheetName, 'control placement is opaque')
    hasPlacement = true
    if (parsed.some((candidate) => intersects(range, candidate))) {
      fail(sheetName, 'control placement intersects the sorted range')
    }
  }

  for (const linkedRange of clientData.matchAll(
    /<(?:[A-Za-z_][\w.-]*:)?Fmla(?:Link|Range)\b[^>]*>([^<]*)<\/(?:[A-Za-z_][\w.-]*:)?Fmla(?:Link|Range)>/g,
  )) {
    const parsed = worksheetQualifiedReferences(linkedRange[1] ?? '', sheetName)
    if (parsed === undefined) fail(sheetName, 'control linked range is opaque')
    if (parsed.some((candidate) => intersects(range, candidate))) {
      fail(sheetName, 'control linked range intersects the sorted range')
    }
  }

  for (const name of ['fmlaLink', 'fmlaRange'] as const) {
    const raw = attribute(controlPartXml, name)
    if (raw === undefined) continue
    const parsed = worksheetQualifiedReferences(raw, sheetName)
    if (parsed === undefined) fail(sheetName, 'control linked range is opaque')
    if (parsed.some((candidate) => intersects(range, candidate))) {
      fail(sheetName, 'control linked range intersects the sorted range')
    }
  }

  if (!hasPlacement) fail(sheetName, 'control placement is opaque')
}

async function assertControlsSafe(
  zip: JSZip,
  sheetName: string,
  range: RangeBounds,
  worksheetPath: string,
  worksheetXml: string,
  relsXml: string,
): Promise<boolean> {
  const controls = [...worksheetXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?control\b([^>]*?)\/\s*>/g)]
  const legacyDrawings = [
    ...worksheetXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?legacyDrawing\b([^>]*?)\/\s*>/g),
  ]
  if (legacyDrawings.length === 0) {
    if (controls.length > 0) fail(sheetName, 'control VML relationship is opaque')
    return false
  }

  const vmlParts: string[] = []
  for (const legacyDrawing of legacyDrawings) {
    const id = attribute(legacyDrawing[1] ?? '', 'id')
    const relationship = id === undefined ? undefined : relationshipDetails(relsXml, id)
    if (relationship === undefined || !relationship.type.endsWith('/vmlDrawing')) {
      fail(sheetName, 'control VML relationship is opaque')
    }
    const part = zip.file(resolvePart(worksheetPath, relationship.target))
    if (part === null) fail(sheetName, 'control VML part is missing')
    vmlParts.push(await part.async('string'))
  }

  const shapes: {
    readonly id: string | undefined
    readonly objectType: string | undefined
    readonly clientData: string | undefined
  }[] = []
  for (const vmlXml of vmlParts) {
    for (const shape of vmlXml.matchAll(
      /<(?:[A-Za-z_][\w.-]*:)?shape\b([^>]*?)(?:\/\s*>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?shape>)/g,
    )) {
      const clientData =
        /<(?:[A-Za-z_][\w.-]*:)?ClientData\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?ClientData>/.exec(
          shape[2] ?? '',
        )
      shapes.push({
        id: attribute(shape[1] ?? '', 'id'),
        objectType: clientData === null ? undefined : attribute(clientData[1] ?? '', 'ObjectType'),
        clientData: clientData?.[2],
      })
    }
  }
  const hasCommentsRelationship = relationshipByType(relsXml, '/comments') !== undefined
  if (shapes.some((shape) => shape.clientData !== undefined && shape.objectType === undefined)) {
    fail(sheetName, 'control placement is opaque')
  }
  if (
    shapes.some((shape) => shape.objectType?.toLowerCase() === 'note') &&
    !hasCommentsRelationship
  ) {
    fail(sheetName, 'legacy drawing addresses are opaque')
  }

  const matchedShapes = new Set<number>()
  for (const control of controls) {
    const id = attribute(control[1] ?? '', 'id')
    const shapeId = attribute(control[1] ?? '', 'shapeId')
    const relationship = id === undefined ? undefined : relationshipDetails(relsXml, id)
    if (relationship === undefined || !relationship.type.endsWith('/ctrlProp')) {
      fail(sheetName, 'control relationship is opaque')
    }
    const controlPart = zip.file(resolvePart(worksheetPath, relationship.target))
    if (controlPart === null) fail(sheetName, 'control part is missing')
    const controlPartXml = relationship.target.toLowerCase().endsWith('.xml')
      ? await controlPart.async('string')
      : ''
    if (shapeId === undefined || !/^[0-9]+$/.test(shapeId)) {
      fail(sheetName, 'control placement is opaque')
    }

    const candidates = shapes
      .map((shape, index) => ({ shape, index }))
      .filter(
        ({ shape }) =>
          shape.objectType?.toLowerCase() !== 'note' &&
          (shape.id === shapeId || shape.id === `_x0000_s${shapeId}`),
      )
    if (candidates.length !== 1 || candidates[0]!.shape.clientData === undefined) {
      fail(sheetName, 'control placement is opaque')
    }
    const matched = candidates[0]!
    matchedShapes.add(matched.index)
    assertControlPlacementSafe(sheetName, range, matched.shape.clientData!, controlPartXml)
  }

  let hasNonNoteShape = false
  for (const [index, shape] of shapes.entries()) {
    if (shape.objectType?.toLowerCase() === 'note') continue
    hasNonNoteShape = true
    if (matchedShapes.has(index)) continue
    if (shape.clientData === undefined) fail(sheetName, 'control placement is opaque')
    assertControlPlacementSafe(sheetName, range, shape.clientData, '')
  }
  return hasNonNoteShape
}

async function assertRelatedPartsSafe(
  zip: JSZip,
  sheetName: string,
  range: RangeBounds,
  worksheetPath: string,
  worksheetXml: string,
): Promise<void> {
  const relsPath = posix.join(
    posix.dirname(worksheetPath),
    '_rels',
    `${posix.basename(worksheetPath)}.rels`,
  )
  const relsEntry = zip.file(relsPath)
  const relsXml = relsEntry === null ? '' : await relsEntry.async('string')
  const hasControls = await assertControlsSafe(
    zip,
    sheetName,
    range,
    worksheetPath,
    worksheetXml,
    relsXml,
  )
  for (const match of worksheetXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?tablePart\b([^>]*?)\/?\s*>/g)) {
    const id = attribute(match[1] ?? '', 'id')
    const target = id === undefined ? undefined : relationshipTarget(relsXml, id)
    if (target === undefined) fail(sheetName, 'table relationship is opaque')
    const part = zip.file(resolvePart(worksheetPath, target))
    if (part === null) fail(sheetName, 'table part is missing')
    const tableXml = await part.async('string')
    assertReferenceSafe(
      sheetName,
      range,
      attribute(/<(?:[A-Za-z_][\w.-]*:)?table\b([^>]*)>/.exec(tableXml)?.[1] ?? '', 'ref'),
      'table',
    )
  }
  for (const match of worksheetXml.matchAll(
    /<(?:[A-Za-z_][\w.-]*:)?pivotTablePart\b([^>]*?)\/?\s*>/g,
  )) {
    const id = attribute(match[1] ?? '', 'id')
    const target = id === undefined ? undefined : relationshipTarget(relsXml, id)
    if (target === undefined) continue
    const part = zip.file(resolvePart(worksheetPath, target))
    if (part === null) continue
    const pivotXml = await part.async('string')
    const locationAttributes = /<(?:[A-Za-z_][\w.-]*:)?location\b([^>]*?)\/?\s*>/.exec(
      pivotXml,
    )?.[1]
    const raw = attribute(locationAttributes ?? '', 'ref')
    const parsed = raw === undefined ? undefined : references(raw)
    if (parsed?.some((candidate) => intersects(range, candidate))) {
      fail(sheetName, 'pivot table intersects the sorted range')
    }
  }
  for (const match of relsXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?Relationship\b[^>]*\/?\s*>/g)) {
    const type = attribute(match[0], 'Type') ?? ''
    if (!type.endsWith('/comments')) continue
    const target = attribute(match[0], 'Target')
    if (target === undefined) fail(sheetName, 'comments relationship is opaque')
    const part = zip.file(resolvePart(worksheetPath, target))
    if (part === null) fail(sheetName, 'comments part is missing')
    const commentsXml = await part.async('string')
    for (const comment of commentsXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?comment\b([^>]*)>/g)) {
      assertReferenceSafe(sheetName, range, attribute(comment[1] ?? '', 'ref'), 'comment')
    }
  }
  // Drawing anchors require full EMU-aware relocation. Until that lands,
  // reject a drawing only when an anchor rectangle intersects the sort.
  for (const drawing of worksheetXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?drawing\b([^>]*?)\/?\s*>/g)) {
    const id = attribute(drawing[1] ?? '', 'id')
    const target = id === undefined ? undefined : relationshipTarget(relsXml, id)
    if (target === undefined) fail(sheetName, 'drawing relationship is opaque')
    const part = zip.file(resolvePart(worksheetPath, target))
    if (part === null) fail(sheetName, 'drawing part is missing')
    const drawingXml = await part.async('string')
    for (const anchor of drawingXml.matchAll(
      /<(?:\w+:)?(?:twoCellAnchor|oneCellAnchor)\b[^>]*>([\s\S]*?)<\/(?:\w+:)?(?:twoCellAnchor|oneCellAnchor)>/g,
    )) {
      const rows = [...(anchor[1] ?? '').matchAll(/<(?:\w+:)?row>([0-9]+)<\/(?:\w+:)?row>/g)].map(
        (entry) => Number(entry[1]),
      )
      const columns = [
        ...(anchor[1] ?? '').matchAll(/<(?:\w+:)?col>([0-9]+)<\/(?:\w+:)?col>/g),
      ].map((entry) => Number(entry[1]))
      if (rows.length === 0 || columns.length === 0) fail(sheetName, 'drawing anchor is opaque')
      const anchorBounds = {
        startRow: Math.min(...rows),
        endRow: Math.max(...rows),
        startColumn: Math.min(...columns),
        endColumn: Math.max(...columns),
      }
      if (intersects(range, anchorBounds))
        fail(sheetName, 'drawing anchor intersects the sorted range')
    }
  }
  if (
    /<(?:[A-Za-z_][\w.-]*:)?legacyDrawing\b/.test(worksheetXml) &&
    !relsXml.includes('/comments') &&
    !hasControls
  ) {
    fail(sheetName, 'legacy drawing addresses are opaque')
  }
}

export async function assertNativeSortRangesSafe(
  bytes: Uint8Array,
  operations: readonly NativeSortRange[],
): Promise<void> {
  if (operations.length === 0) return
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const workbook = await workbookContext(zip)
  const richSharedStrings = await richSharedStringIndexes(zip, workbook)
  for (const operation of operations) {
    const path = await worksheetPath(workbook, operation.sheetName)
    const part = zip.file(path)
    if (part === null) fail(operation.sheetName, 'worksheet part is missing')
    const xml = await part.async('string')
    assertWorksheetXmlSafe(operation.sheetName, operation.bounds, xml, richSharedStrings)
    await assertRelatedPartsSafe(zip, operation.sheetName, operation.bounds, path, xml)
  }
}
