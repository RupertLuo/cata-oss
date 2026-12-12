import { parseRelationshipsStrict } from './ooxml-package-xml'
import { relsPathFor, resolveRelTarget, type MutablePackage } from './xlsx-drawing-add'
import { removeRelationshipById, removeWorksheetOverride } from './xlsx-sheets'

const PIVOT_TABLE_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotTable'
const PIVOT_CACHE_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheDefinition'
const PIVOT_RECORDS_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/pivotCacheRecords'

export class PivotRemoveError extends Error {}

export interface PivotRemoval {
  readonly worksheetPath: string
  readonly pivotTablePath: string
  readonly cacheDefinitionPath: string
}

interface ValidatedRemoval extends PivotRemoval {
  readonly worksheetRelationshipId: string
  readonly workbookRelationshipId: string
  readonly recordsPath: string
  readonly pivotTableRelationshipsPath: string
  readonly cacheRelationshipsPath: string
}

export async function applyPivotRemovals(
  pkg: MutablePackage,
  removals: readonly PivotRemoval[],
  workbookXml: string,
  touchedEntries: Set<string>,
): Promise<string> {
  let patchedWorkbookXml = workbookXml
  for (const removal of removals) {
    const graph = await validateRemovalGraph(pkg, removal, patchedWorkbookXml)

    const worksheetXml = await pkg.readText(removal.worksheetPath)
    pkg.write(
      removal.worksheetPath,
      removeWorksheetPivotTablePart(worksheetXml, graph.worksheetRelationshipId),
    )
    touchedEntries.add(removal.worksheetPath)

    const worksheetRelationshipsPath = relsPathFor(removal.worksheetPath)
    pkg.write(
      worksheetRelationshipsPath,
      removeRelationshipById(
        await pkg.readText(worksheetRelationshipsPath),
        graph.worksheetRelationshipId,
      ),
    )
    touchedEntries.add(worksheetRelationshipsPath)

    const workbookRelationshipsPath = 'xl/_rels/workbook.xml.rels'
    pkg.write(
      workbookRelationshipsPath,
      removeRelationshipById(
        await pkg.readText(workbookRelationshipsPath),
        graph.workbookRelationshipId,
      ),
    )
    touchedEntries.add(workbookRelationshipsPath)
    patchedWorkbookXml = removeWorkbookPivotCache(patchedWorkbookXml, graph.workbookRelationshipId)

    const removedPaths = [
      removal.pivotTablePath,
      graph.pivotTableRelationshipsPath,
      removal.cacheDefinitionPath,
      graph.cacheRelationshipsPath,
      graph.recordsPath,
    ]
    for (const path of removedPaths) pkg.remove(path)

    const contentTypesPath = '[Content_Types].xml'
    let contentTypesXml = await pkg.readText(contentTypesPath)
    for (const path of [removal.pivotTablePath, removal.cacheDefinitionPath, graph.recordsPath]) {
      contentTypesXml = removeWorksheetOverride(contentTypesXml, path)
    }
    pkg.write(contentTypesPath, contentTypesXml)
    touchedEntries.add(contentTypesPath)
  }
  return patchedWorkbookXml
}

async function validateRemovalGraph(
  pkg: MutablePackage,
  removal: PivotRemoval,
  workbookXml: string,
): Promise<ValidatedRemoval> {
  assertSafePath(removal.worksheetPath, /^xl\/worksheets\/[A-Za-z0-9._-]+\.xml$/, 'worksheet')
  assertSafePath(removal.pivotTablePath, /^xl\/pivotTables\/[A-Za-z0-9._-]+\.xml$/, 'pivot table')
  assertSafePath(
    removal.cacheDefinitionPath,
    /^xl\/pivotCache\/[A-Za-z0-9._-]+\.xml$/,
    'pivot cache definition',
  )
  for (const path of [removal.worksheetPath, removal.pivotTablePath, removal.cacheDefinitionPath]) {
    if (!(await pkg.has(path))) throw new PivotRemoveError(`Workbook is missing ${path}.`)
  }

  const worksheetRelationshipsPath = relsPathFor(removal.worksheetPath)
  if (!(await pkg.has(worksheetRelationshipsPath))) {
    throw new PivotRemoveError(`${removal.worksheetPath} has no relationships part.`)
  }
  const worksheetRelationships = parseRelationshipsStrict(
    await pkg.readText(worksheetRelationshipsPath),
    worksheetRelationshipsPath,
  ).filter(
    (relationship) =>
      relationship.type === PIVOT_TABLE_REL_TYPE &&
      resolveRelTarget(removal.worksheetPath, relationship.target) === removal.pivotTablePath,
  )
  if (worksheetRelationships.length !== 1) {
    throw new PivotRemoveError(`${removal.pivotTablePath} has no unique worksheet relationship.`)
  }
  const worksheetRelationshipId = worksheetRelationships[0]!.id
  assertWorksheetReferencesRelationship(
    await pkg.readText(removal.worksheetPath),
    worksheetRelationshipId,
  )

  const pivotTableRelationshipsPath = relsPathFor(removal.pivotTablePath)
  if (!(await pkg.has(pivotTableRelationshipsPath))) {
    throw new PivotRemoveError(`${removal.pivotTablePath} has no relationships part.`)
  }
  const pivotTableRelationships = parseRelationshipsStrict(
    await pkg.readText(pivotTableRelationshipsPath),
    pivotTableRelationshipsPath,
  )
  if (
    pivotTableRelationships.length !== 1 ||
    pivotTableRelationships[0]?.type !== PIVOT_CACHE_REL_TYPE ||
    resolveRelTarget(removal.pivotTablePath, pivotTableRelationships[0].target) !==
      removal.cacheDefinitionPath
  ) {
    throw new PivotRemoveError(`${removal.pivotTablePath} has an unsupported relationship graph.`)
  }
  await assertCacheIsNotShared(pkg, removal.pivotTablePath, removal.cacheDefinitionPath)

  const workbookRelationshipsPath = 'xl/_rels/workbook.xml.rels'
  const workbookRelationships = parseRelationshipsStrict(
    await pkg.readText(workbookRelationshipsPath),
    workbookRelationshipsPath,
  ).filter(
    (relationship) =>
      relationship.type === PIVOT_CACHE_REL_TYPE &&
      resolveRelTarget('xl/workbook.xml', relationship.target) === removal.cacheDefinitionPath,
  )
  if (workbookRelationships.length !== 1) {
    throw new PivotRemoveError(
      `${removal.cacheDefinitionPath} has no unique workbook relationship.`,
    )
  }
  const workbookRelationshipId = workbookRelationships[0]!.id
  assertWorkbookReferencesRelationship(workbookXml, workbookRelationshipId)

  const cacheRelationshipsPath = relsPathFor(removal.cacheDefinitionPath)
  if (!(await pkg.has(cacheRelationshipsPath))) {
    throw new PivotRemoveError(`${removal.cacheDefinitionPath} has no relationships part.`)
  }
  const cacheRelationships = parseRelationshipsStrict(
    await pkg.readText(cacheRelationshipsPath),
    cacheRelationshipsPath,
  )
  if (cacheRelationships.length !== 1 || cacheRelationships[0]?.type !== PIVOT_RECORDS_REL_TYPE) {
    throw new PivotRemoveError(
      `${removal.cacheDefinitionPath} has an unsupported relationship graph.`,
    )
  }
  const recordsPath = resolveRelTarget(removal.cacheDefinitionPath, cacheRelationships[0].target)
  assertSafePath(recordsPath, /^xl\/pivotCache\/[A-Za-z0-9._-]+\.xml$/, 'pivot cache records')
  if (!(await pkg.has(recordsPath)))
    throw new PivotRemoveError(`Workbook is missing ${recordsPath}.`)
  if (await pkg.has(relsPathFor(recordsPath))) {
    throw new PivotRemoveError(`${recordsPath} unexpectedly has a relationships part.`)
  }
  await assertRecordsAreNotShared(pkg, removal.cacheDefinitionPath, recordsPath)

  return {
    ...removal,
    worksheetRelationshipId,
    workbookRelationshipId,
    recordsPath,
    pivotTableRelationshipsPath,
    cacheRelationshipsPath,
  }
}

async function assertCacheIsNotShared(
  pkg: MutablePackage,
  removedTablePath: string,
  cachePath: string,
): Promise<void> {
  for (const path of await pkg.paths()) {
    const match = /^xl\/pivotTables\/_rels\/(.+\.xml)\.rels$/.exec(path)
    if (match === null) continue
    const tablePath = `xl/pivotTables/${match[1]}`
    if (tablePath === removedTablePath) continue
    const relationships = parseRelationshipsStrict(await pkg.readText(path), path)
    if (
      relationships.some(
        (relationship) =>
          relationship.type === PIVOT_CACHE_REL_TYPE &&
          resolveRelTarget(tablePath, relationship.target) === cachePath,
      )
    ) {
      throw new PivotRemoveError(`${cachePath} is shared by another pivot table.`)
    }
  }
}

async function assertRecordsAreNotShared(
  pkg: MutablePackage,
  removedCachePath: string,
  recordsPath: string,
): Promise<void> {
  for (const path of await pkg.paths()) {
    const match = /^xl\/pivotCache\/_rels\/(.+\.xml)\.rels$/.exec(path)
    if (match === null) continue
    const cachePath = `xl/pivotCache/${match[1]}`
    if (cachePath === removedCachePath) continue
    const relationships = parseRelationshipsStrict(await pkg.readText(path), path)
    if (
      relationships.some(
        (relationship) =>
          relationship.type === PIVOT_RECORDS_REL_TYPE &&
          resolveRelTarget(cachePath, relationship.target) === recordsPath,
      )
    ) {
      throw new PivotRemoveError(`${recordsPath} is shared by another pivot cache.`)
    }
  }
}

function assertWorksheetReferencesRelationship(xml: string, relationshipId: string): void {
  const references = [
    ...xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?pivotTablePart\b[^>]*\/?\s*>/g),
  ].filter((match) => readAttribute(match[0], 'r:id') === relationshipId)
  if (references.length !== 1) {
    throw new PivotRemoveError(`Worksheet does not reference pivot relationship ${relationshipId}.`)
  }
}

function assertWorkbookReferencesRelationship(xml: string, relationshipId: string): void {
  const references = [...xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?pivotCache\b[^>]*\/?\s*>/g)].filter(
    (match) => readAttribute(match[0], 'r:id') === relationshipId,
  )
  if (references.length !== 1) {
    throw new PivotRemoveError(`Workbook does not reference pivot cache ${relationshipId}.`)
  }
}

function removeWorksheetPivotTablePart(xml: string, relationshipId: string): string {
  const wrapper = /<((?:[A-Za-z_][\w.-]*:)?pivotTableParts)\b([^>]*)>([\s\S]*?)<\/\1>/.exec(xml)
  if (wrapper === null) throw new PivotRemoveError('Worksheet has no pivotTableParts element.')
  let removed = 0
  const body = wrapper[3]!.replace(
    /<(?:[A-Za-z_][\w.-]*:)?pivotTablePart\b[^>]*\/?\s*>/g,
    (element) => {
      if (readAttribute(element, 'r:id') !== relationshipId) return element
      removed += 1
      return ''
    },
  )
  if (removed !== 1) throw new PivotRemoveError('Worksheet pivotTableParts is inconsistent.')
  const remaining = [...body.matchAll(/<(?:[A-Za-z_][\w.-]*:)?pivotTablePart\b/g)].length
  if (remaining === 0) return xml.replace(wrapper[0], '')
  const opening = `<${wrapper[1]}${setCountAttribute(wrapper[2]!, remaining)}>`
  return xml.replace(wrapper[0], `${opening}${body}</${wrapper[1]}>`)
}

function removeWorkbookPivotCache(xml: string, relationshipId: string): string {
  const wrapper = /<((?:[A-Za-z_][\w.-]*:)?pivotCaches)\b([^>]*)>([\s\S]*?)<\/\1>/.exec(xml)
  if (wrapper === null) throw new PivotRemoveError('Workbook has no pivotCaches element.')
  let removed = 0
  const body = wrapper[3]!.replace(
    /<(?:[A-Za-z_][\w.-]*:)?pivotCache\b[^>]*\/?\s*>/g,
    (element) => {
      if (readAttribute(element, 'r:id') !== relationshipId) return element
      removed += 1
      return ''
    },
  )
  if (removed !== 1) throw new PivotRemoveError('Workbook pivotCaches is inconsistent.')
  const remaining = [...body.matchAll(/<(?:[A-Za-z_][\w.-]*:)?pivotCache\b/g)].length
  return xml.replace(
    wrapper[0],
    remaining === 0 ? '' : `<${wrapper[1]}${wrapper[2]}>${body}</${wrapper[1]}>`,
  )
}

function setCountAttribute(attributes: string, count: number): string {
  if (/\bcount="[^"]*"/.test(attributes)) {
    return attributes.replace(/\bcount="[^"]*"/, `count="${count}"`)
  }
  return `${attributes} count="${count}"`
}

function readAttribute(element: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)${escapeRegExp(name)}="([^"]*)"`).exec(element)?.[1]
}

function assertSafePath(path: string, pattern: RegExp, kind: string): void {
  if (!pattern.test(path)) throw new PivotRemoveError(`Pivot ${kind} path is unsafe: ${path}`)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
