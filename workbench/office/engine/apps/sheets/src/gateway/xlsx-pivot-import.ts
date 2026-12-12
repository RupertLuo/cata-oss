import { parseRange } from '../domain/cell-address'
import type { SheetPivotSummarizeFunction, SheetPivotTableState } from '../domain/workbook.types'
import { parseRelationshipsStrict } from './ooxml-package-xml'
import { parsePivotDefinition } from './xlsx-pivot'

interface PivotReader {
  has(path: string): Promise<boolean>
  readText(path: string): Promise<string>
}

export interface PivotIdentityMetadata {
  readonly id: string
  readonly name: string
}

const PIVOT_TABLE_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotTable'
const PIVOT_CACHE_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheDefinition'

const PUBLIC_AGGREGATE: Record<string, SheetPivotSummarizeFunction> = {
  sum: 'SUM',
  count: 'COUNT',
  countNums: 'COUNTNUMS',
  average: 'AVERAGE',
  max: 'MAX',
  min: 'MIN',
  product: 'PRODUCT',
  stdDev: 'STDEV',
  stdDevp: 'STDEVP',
  var: 'VAR',
  varp: 'VARP',
}

function attribute(xml: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)${name.replace(':', '\\:')}="([^"]*)"`).exec(xml)?.[1]
}

function decode(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

function relsPathFor(path: string): string {
  return path.replace(/\/([^/]+)$/, '/_rels/$1.rels')
}

function resolveTarget(sourcePath: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const parts = sourcePath.split('/')
  parts.pop()
  for (const segment of target.replaceAll('\\', '/').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0) throw new Error(`pivot relationship escapes the package: ${target}`)
      parts.pop()
    } else {
      parts.push(segment)
    }
  }
  return parts.join('/')
}

function identityForName(identities: readonly PivotIdentityMetadata[], name: string): string {
  return identities.find((identity) => identity.name === name)?.id ?? name
}

export async function importWorksheetPivots(
  reader: PivotReader,
  worksheetPath: string,
  worksheetXml: string,
  sourceSheetIdsByName: ReadonlyMap<string, string>,
  identities: readonly PivotIdentityMetadata[],
): Promise<SheetPivotTableState[]> {
  const relIds = [
    ...worksheetXml.matchAll(/<pivotTablePart\b[^>]*\br:id="([^"]+)"[^>]*\/?\s*>/g),
  ].map((match) => match[1]!)
  if (relIds.length === 0) return []
  const worksheetRelsPath = relsPathFor(worksheetPath)
  if (!(await reader.has(worksheetRelsPath))) {
    throw new Error(`${worksheetPath} has pivotTableParts but no relationships part`)
  }
  const worksheetRels = parseRelationshipsStrict(
    await reader.readText(worksheetRelsPath),
    worksheetRelsPath,
  )
  const pivots: SheetPivotTableState[] = []
  for (const relationshipId of relIds) {
    const relationship = worksheetRels.find((entry) => entry.id === relationshipId)
    if (relationship === undefined || relationship.type !== PIVOT_TABLE_REL_TYPE) {
      throw new Error(`${worksheetPath} pivot relationship ${relationshipId} is invalid`)
    }
    const pivotTablePath = resolveTarget(worksheetPath, relationship.target)
    const pivotTableXml = await reader.readText(pivotTablePath)
    const pivotRelsPath = relsPathFor(pivotTablePath)
    if (!(await reader.has(pivotRelsPath))) {
      throw new Error(`${pivotTablePath} has no relationships part`)
    }
    const cacheRelationship = parseRelationshipsStrict(
      await reader.readText(pivotRelsPath),
      pivotRelsPath,
    ).find((entry) => entry.type === PIVOT_CACHE_REL_TYPE)
    if (cacheRelationship === undefined) {
      throw new Error(`${pivotTablePath} has no pivot cache relationship`)
    }
    const cacheDefinitionPath = resolveTarget(pivotTablePath, cacheRelationship.target)
    const definition = parsePivotDefinition(
      pivotTableXml,
      await reader.readText(cacheDefinitionPath),
    )
    const name = decode(attribute(pivotTableXml, 'name') ?? '')
    if (name === '') throw new Error(`${pivotTablePath} has no pivot name`)
    const sourceSheetId = sourceSheetIdsByName.get(definition.sourceSheet)
    if (sourceSheetId === undefined) {
      throw new Error(`${pivotTablePath} references unknown source sheet ${definition.sourceSheet}`)
    }
    const outputRange = parseRange(definition.outputRef)
    const sourceRange = parseRange(definition.sourceRef)
    const pivotValues = definition.dataFields.flatMap((field) => {
      if (field.formula !== undefined) return []
      const summarizeFunction = PUBLIC_AGGREGATE[field.subtotal]
      return summarizeFunction === undefined
        ? []
        : [{ sourceDataColumn: field.field, summarizeFunction }]
    })
    const calculatedValues = definition.dataFields.flatMap((field) =>
      field.formula === undefined
        ? []
        : [{ name: definition.fields[field.field]?.name ?? field.name, formula: field.formula }],
    )
    pivots.push({
      id: identityForName(identities, name),
      name,
      sourceSheetId,
      sourceRange,
      anchorRow: outputRange.startRow,
      anchorColumn: outputRange.startColumn,
      rowGroups: definition.rowFields.map((sourceDataColumn) => ({ sourceDataColumn })),
      columnGroups: definition.colFields.map((sourceDataColumn) => ({ sourceDataColumn })),
      pivotValues,
      filters: definition.pageFields.map((field) => ({ sourceDataColumn: field.field })),
      calculatedValues,
      outputRange,
      persistence: {
        pivotTablePath,
        cacheDefinitionPath,
        ...(definition.unsupported.length === 0 ? {} : { opaque: true as const }),
      },
    })
  }
  const nativeNames = new Set(pivots.map((pivot) => pivot.name))
  if (identities.some((identity) => !nativeNames.has(identity.name))) {
    throw new Error('pivot identity metadata does not match native pivot tables')
  }
  return pivots
}
