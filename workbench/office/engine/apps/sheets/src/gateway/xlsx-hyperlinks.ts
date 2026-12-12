import { allocateRelationshipIds } from './xlsx-sheets'

/// Surgical hyperlink editing for a worksheet part and its .rels sibling.
/// External targets live as TargetMode="External" relationships referenced by
/// r:id; internal anchors use the `location` attribute and need no rel.

export class HyperlinkEditError extends Error {}

export interface HyperlinkEdit {
  readonly row: number
  readonly column: number
  /// '#Sheet!A1' = internal anchor (leading '#' stripped into `location`);
  /// anything else = external URL; null removes the link.
  readonly target: string | null
  readonly display?: string | undefined
  readonly tooltip?: string | undefined
}

export interface ImportedHyperlink {
  readonly address: string
  readonly row: number
  readonly column: number
  readonly target: string
  readonly display?: string | undefined
  readonly tooltip?: string | undefined
  readonly location?: string | undefined
}

export interface HyperlinkPatch {
  readonly worksheetXml: string
  /// null when the sheet had no rels file and still needs none.
  readonly relsXml: string | null
  readonly relsChanged: boolean
}

const HYPERLINK_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink'
const EMPTY_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '</Relationships>'

export function applyHyperlinkEdits(
  worksheetXml: string,
  relsXml: string | null,
  edits: readonly HyperlinkEdit[],
): HyperlinkPatch {
  let xml = worksheetXml
  let rels = relsXml
  let relsChanged = false

  const relIdsInUse = (): Set<string> => {
    const used = new Set<string>()
    for (const match of xml.matchAll(/<hyperlink\b[^>]*\/?>/g)) {
      const id = xmlAttribute(match[0], 'r:id')
      if (id !== undefined) used.add(id)
    }
    return used
  }
  const dropUnusedRel = (relId: string): void => {
    if (rels === null || relIdsInUse().has(relId)) return
    const next = rels.replace(/<Relationship\b[^>]*\/?>/g, (element) =>
      xmlAttribute(element, 'Id') === relId ? '' : element,
    )
    if (next !== rels) {
      rels = next
      relsChanged = true
    }
  }
  const allocateRel = (target: string): string => {
    if (rels === null) {
      rels = EMPTY_RELS
      relsChanged = true
    }
    const relId = allocateRelationshipIds(rels, 1)[0]!
    const element =
      `<Relationship Id="${relId}" Type="${HYPERLINK_REL_TYPE}" ` +
      `Target="${escapeXmlAttribute(target)}" TargetMode="External"/>`
    rels = rels.replace('</Relationships>', () => `${element}</Relationships>`)
    relsChanged = true
    return relId
  }

  for (const edit of edits) {
    const ref = toA1(edit.row, edit.column)
    const existingElements = [...xml.matchAll(/<hyperlink\b[^>]*\/?>/g)]
      .map((match) => match[0])
      .filter((element) => xmlAttribute(element, 'ref')?.toUpperCase() === ref)
    const existingRelIds = new Set<string>()
    for (const existing of existingElements) {
      const relationshipId = xmlAttribute(existing, 'r:id')
      if (relationshipId !== undefined) existingRelIds.add(relationshipId)
      xml = xml.replace(existing, '')
    }
    for (const relationshipId of existingRelIds) dropUnusedRel(relationshipId)
    if (edit.target === null) continue

    const targetAttribute = edit.target.startsWith('#')
      ? ` location="${escapeXmlAttribute(edit.target.slice(1))}"`
      : ` r:id="${allocateRel(edit.target)}"`
    const displayAttribute =
      edit.display === undefined ? '' : ` display="${escapeXmlAttribute(edit.display)}"`
    const tooltipAttribute =
      edit.tooltip === undefined ? '' : ` tooltip="${escapeXmlAttribute(edit.tooltip)}"`
    const element = `<hyperlink ref="${ref}"${targetAttribute}${displayAttribute}${tooltipAttribute}/>`
    xml = insertHyperlinkElement(xml, element)
  }

  // An emptied section must go — Excel repairs `<hyperlinks/>` with no children.
  xml = xml.replace(/<hyperlinks>\s*<\/hyperlinks>/, '')
  return { worksheetXml: xml, relsXml: rels, relsChanged }
}

export function parseWorksheetHyperlinks(
  worksheetXml: string,
  relsXml: string | null,
): ImportedHyperlink[] {
  const relationshipTargets = new Map<string, string>()
  for (const match of relsXml?.matchAll(/<Relationship\b[^>]*\/?>/g) ?? []) {
    const element = match[0]
    if (xmlAttribute(element, 'Type') !== HYPERLINK_REL_TYPE) continue
    if (xmlAttribute(element, 'TargetMode') !== 'External') {
      throw new HyperlinkEditError('Hyperlink relationship is not external.')
    }
    const id = xmlAttribute(element, 'Id')
    const target = xmlAttribute(element, 'Target')
    if (id === undefined || target === undefined) {
      throw new HyperlinkEditError('Hyperlink relationship is missing an id or target.')
    }
    relationshipTargets.set(id, target)
  }

  const result: ImportedHyperlink[] = []
  for (const match of worksheetXml.matchAll(/<hyperlink\b[^>]*\/?>/g)) {
    const element = match[0]
    const address = xmlAttribute(element, 'ref')
    if (address === undefined) throw new HyperlinkEditError('Hyperlink is missing its cell ref.')
    const coordinate = fromA1(address)
    const relationshipId = xmlAttribute(element, 'r:id')
    const location = xmlAttribute(element, 'location')
    if ((relationshipId === undefined) === (location === undefined)) {
      throw new HyperlinkEditError(`Hyperlink ${address} must have exactly one target.`)
    }
    const target =
      location !== undefined ? `#${location}` : relationshipTargets.get(relationshipId!)
    if (target === undefined) {
      throw new HyperlinkEditError(`Hyperlink ${address} references a missing relationship.`)
    }
    const display = xmlAttribute(element, 'display')
    const tooltip = xmlAttribute(element, 'tooltip')
    result.push({
      address,
      ...coordinate,
      target,
      ...(display === undefined ? {} : { display }),
      ...(tooltip === undefined ? {} : { tooltip }),
      ...(location === undefined ? {} : { location }),
    })
  }
  return result
}

function insertHyperlinkElement(xml: string, element: string): string {
  if (xml.includes('</hyperlinks>')) {
    return xml.replace('</hyperlinks>', () => `${element}</hyperlinks>`)
  }
  const section = `<hyperlinks>${element}</hyperlinks>`
  // Schema order: hyperlinks follows dataValidations / conditionalFormatting /
  // mergeCells / sheetData and precedes print-related elements and drawings.
  const anchor =
    /<printOptions\b|<pageMargins\b|<pageSetup\b|<headerFooter\b|<rowBreaks\b|<colBreaks\b|<drawing\b|<legacyDrawing\b|<picture\b|<oleObjects\b|<tableParts\b|<extLst\b/.exec(
      xml,
    )
  if (anchor) {
    return xml.slice(0, anchor.index) + section + xml.slice(anchor.index)
  }
  const end = xml.lastIndexOf('</worksheet>')
  if (end === -1) throw new HyperlinkEditError('Worksheet has no closing element.')
  return xml.slice(0, end) + section + xml.slice(end)
}

/// Adding an r:id-based link needs the relationships namespace on the root.
export function ensureRelationshipNamespace(worksheetXml: string): string {
  const root = /<worksheet\b[^>]*>/.exec(worksheetXml)?.[0]
  if (!root || root.includes('xmlns:r=')) return worksheetXml
  const patched = root.replace(
    /<worksheet\b/,
    '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
  )
  return worksheetXml.replace(root, () => patched)
}

function toA1(row: number, column: number): string {
  let letters = ''
  let remaining = column + 1
  while (remaining > 0) {
    remaining -= 1
    letters = String.fromCharCode(65 + (remaining % 26)) + letters
    remaining = Math.floor(remaining / 26)
  }
  return `${letters}${row + 1}`
}

function fromA1(address: string): { row: number; column: number } {
  const match = /^([A-Za-z]{1,3})([1-9][0-9]*)$/.exec(address)
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new HyperlinkEditError(`Unsupported hyperlink ref "${address}".`)
  }
  let column = 0
  for (const character of match[1].toUpperCase()) {
    column = column * 26 + character.charCodeAt(0) - 64
  }
  const row = Number(match[2]) - 1
  if (!Number.isSafeInteger(row) || row > 1_048_575 || column > 16_384) {
    throw new HyperlinkEditError(`Hyperlink ref "${address}" is out of bounds.`)
  }
  return { row, column: column - 1 }
}

function xmlAttribute(element: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const value = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(["'])(.*?)\\1`).exec(element)?.[2]
  return value === undefined ? undefined : decodeXmlAttribute(value)
}

function decodeXmlAttribute(input: string): string {
  return input
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function escapeXmlAttribute(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}
