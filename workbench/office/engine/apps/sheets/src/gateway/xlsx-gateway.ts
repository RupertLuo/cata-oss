import { createHash } from 'node:crypto'
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import JSZip from 'jszip'
import { XMLParser, XMLValidator } from 'fast-xml-parser'

import type {
  CellFormatState,
  CellState,
  ChangePlan,
  SheetAutoFilterState,
  SheetDataValidationState,
  SheetImageState,
  WorkbookSnapshot,
  WorksheetState,
} from '../domain/workbook.types'
import {
  decodeSheetImageBytes,
  MAX_SHEET_IMAGE_BYTES,
  MAX_SHEET_IMAGE_RESOURCES,
  MAX_SHEET_IMAGE_TOTAL_BYTES,
  MAX_SHEET_IMAGE_VISUALS,
  type SheetImageResource,
  type SheetImageMime,
} from './sheet-image-input'
import {
  columnIndex,
  columnLabel,
  parseAddress,
  parseRange,
  type RangeBounds,
} from '../domain/cell-address'
import { visitFormulaQualifiers, visitFormulaReferences } from '../domain/formula-sheet-reference'
import { parseOoxmlSheetId, sheetNameKey, sheetNamesEqual } from '../domain/sheet-identity'
import type {
  WorkbookChartEdit,
  WorkbookRichRun,
  WorkbookStyleEdit,
  WorkbookVisualEdit,
} from '../shared/desktop-api'
import { applyChartEdit } from './xlsx-chart'
import { importSheetCharts } from './xlsx-chart-import'
import {
  importDefaultCellFormat,
  importDefaultCellFormatSafety,
  importResolvedSheetFormats,
  type DefaultCellFormatSafety,
} from './xlsx-format-import'
import { applyVisualEdits } from './xlsx-drawing-edit'
import {
  applyVisualAdditions,
  type ChartAdd,
  type ContentTypeRegistrations,
  type DrawingAnchor,
  type ImageAdd,
  parseContentTypesStrict,
  relsPathFor,
  resolveRelTarget,
  type ShapeAdd,
} from './xlsx-drawing-add'
import {
  parseNamespacedXml,
  parseRelationshipsStrict,
  type NamespacedXmlElement,
} from './ooxml-package-xml'
import { applyTableAdditions, type TableArea } from './xlsx-table-add'
import type { PivotFilterDef } from '../domain/pivot-filters'
import {
  applyPivotAdditions,
  type PivotAddGrouping,
  type PivotAddRowLine,
  type PivotValueSpec,
} from './xlsx-pivot-add'
import { applyPivotRemovals } from './xlsx-pivot-remove'
import type { FilterOwnershipMetadata, SheetFilterState } from './xlsx-filter'
import { applyFilterState, parseAutoFilter } from './xlsx-filter'
import type { SheetAllocation, SheetEditPlan, SheetElement } from './xlsx-sheets'
import {
  addWorksheetOverride,
  addWorksheetRelationship,
  allocateRelationshipIds,
  applySheetPlanToWorkbookXml,
  assertNoSheetScopedDefinedNames,
  buildWorksheetPartXml,
  chartReferencesSheet,
  definedNamesReferenceSheet,
  maxSheetIdInWorkbook,
  parseSheetElements,
  prepareClonedSheetRels,
  removeRelationshipById,
  removeWorksheetOverride,
  renameSheetReferencesInChart,
  renameSheetReferencesInDefinedNames,
  renameSheetReferencesInWorksheet,
  sanitizeClonedWorksheetXml,
  SheetEditError,
  stripPageSetupRelIds,
  validateSheetName,
  worksheetReferencesSheet,
} from './xlsx-sheets'
import type { StructuralOp } from './xlsx-structure'
import { applyCfRules, parseConditionalFormats, type CfWireRule } from './xlsx-cf'
import {
  applyDefinedNamesState,
  DefinedNameError,
  type DefinedNamesState,
} from './xlsx-defined-names'
import { applyDvRules, parseDataValidations, type DvWireRule } from './xlsx-dv'
import {
  applyPageSetupState,
  applyPrintAreas,
  parseFrozenPane,
  type SheetPageSetupState,
} from './xlsx-page-setup'
import { applySheetProtection } from './xlsx-protection'
import { applySheetNotes, type SheetNote } from './xlsx-notes'
import {
  applySparklineAdditions,
  type SheetSparklineAddition,
  type SparklineGroupAdd,
} from './xlsx-sparkline'
import { setPivotRefreshOnLoad } from './xlsx-pivot'
import { importWorksheetPivots, type PivotIdentityMetadata } from './xlsx-pivot-import'
import { applyPivotLayoutExpansions, type PivotRefreshUpdate } from './xlsx-pivot-expand'
import {
  applyHyperlinkEdits,
  ensureRelationshipNamespace,
  parseWorksheetHyperlinks,
  type HyperlinkEdit,
} from './xlsx-hyperlinks'
import {
  applyStructuralOps,
  isShiftingOp,
  shiftChartReferences,
  shiftCrossSheetFormulas,
  shiftDefinedNames,
  shiftDrawingAnchors,
  shiftTablePart,
  StructuralShiftError,
} from './xlsx-structure'
import { StylesheetEditor } from './xlsx-styles'

const MAX_ENTRY_COUNT = 10_000
const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024

export interface PackageEntry {
  readonly path: string
  readonly size: number
  readonly sha256: string
}

export interface XlsxMutation {
  readonly buffer: Buffer
  readonly touchedEntries: readonly string[]
  /// Entries intentionally dropped from the package (e.g. a stale calcChain).
  readonly removedEntries: readonly string[]
  /// Entries intentionally created (e.g. an added worksheet part).
  readonly addedEntries: readonly string[]
  readonly beforeEntries: readonly PackageEntry[]
  readonly afterEntries: readonly PackageEntry[]
}

export interface SheetStructuralOps {
  readonly sheetName: string
  readonly ops: readonly StructuralOp[]
}

export interface SheetHyperlinkEdits {
  readonly sheetName: string
  readonly edits: readonly HyperlinkEdit[]
  /** Final stable identities for this sheet; omitted by legacy renderer saves. */
  readonly stableIdentities?:
    | readonly { readonly sheetId: string; readonly address: string; readonly id: string }[]
    | undefined
}

export interface SheetCfState {
  readonly sheetName: string
  readonly rules: readonly CfWireRule[]
}

export interface SheetDvState {
  readonly sheetName: string
  readonly rules: readonly DvWireRule[]
}

export interface SheetProtectionState {
  readonly sheetName: string
  readonly protected: boolean
}

/// Recalculated cached values for formula cells: the engine already
/// computed them for the screen, and the save writes them into <v> so the file's
/// inputs and outputs agree even for readers without a formula engine
/// (openpyxl data_only, pandas, preview services).
export interface SheetFormulaValues {
  readonly sheetName: string
  readonly cells: readonly {
    readonly row: number
    readonly column: number
    readonly value: string | number | boolean | null
  }[]
}

export interface ImportedXlsx {
  readonly snapshot: WorkbookSnapshot
  readonly sheetNamesById: Readonly<Record<string, string>>
  readonly defaultCellStyle?: CellFormatState | undefined
  readonly defaultCellFormatSafety?: DefaultCellFormatSafety | undefined
  readonly imageResources?: readonly SheetImageResource[] | undefined
}

export interface CellEdit {
  readonly sheetName: string
  readonly row: number
  readonly column: number
  /// false = style-only edit; the cell's stored content stays untouched.
  readonly writeValue: boolean
  readonly cell: CellState
  readonly style?: WorkbookStyleEdit | undefined
  /// Per-run styling for a rich-text string value.
  readonly rich?: readonly WorkbookRichRun[] | undefined
  /// Reset the cell to the default style (xf 0) before applying `style`.
  readonly styleReset?: boolean | undefined
  /// Internal save-planner hint: when clearing the style of a contentless
  /// cell absent from the target snapshot, remove the now-redundant <c>.
  readonly removeIfEmpty?: boolean | undefined
}

/// Read access to the entries of a source package, independent of whether
/// the bytes live in an in-memory JSZip buffer or behind the sidecar.
export interface EntrySource {
  paths(): Promise<readonly string[]>
  has(path: string): Promise<boolean>
  uncompressedSize?(path: string): Promise<number | undefined>
  readText(path: string): Promise<string>
  readBinary?(path: string): Promise<Uint8Array>
  /// False when the entry is too large to load for patching (readText would
  /// fail). Absent means everything is patchable (in-memory sources).
  canPatch?(path: string): Promise<boolean>
  /// Whether the entry's decoded XML text contains `needle`; consulted only
  /// for entries that cannot be patched, to decide skip vs fail-closed.
  containsText?(path: string, needle: string): Promise<boolean>
}

export type DeferredStructureOperation =
  | {
      readonly kind: 'insert-range' | 'delete-range'
      readonly sheetName: string
      readonly dimension: 'row' | 'col'
      readonly bounds: RangeBounds
    }
  | {
      readonly kind: 'move-dimension'
      readonly sheetName: string
      readonly dimension: 'row' | 'col'
      readonly index: number
      readonly count: number
      readonly destination: number
    }

/// The entry-level outcome of patch planning: what an assembler (in-memory
/// JSZip or the sidecar streaming writer) must replace, add, and drop.
export interface MutationPlan {
  readonly replaced: ReadonlyMap<string, string>
  readonly added: ReadonlyMap<string, string>
  /// Non-text entries (media bytes); disjoint from `added`.
  readonly addedBinary: ReadonlyMap<string, Uint8Array>
  readonly removedEntries: readonly string[]
  readonly addedEntries: readonly string[]
  readonly touchedEntries: readonly string[]
}

/// Overlay of pending edits on top of a read-only source package. Planning
/// code reads through the overlay so later stages see earlier rewrites.
class PackageEditor {
  private readonly overlay = new Map<string, string>()
  private readonly binaryOverlay = new Map<string, Uint8Array>()
  private readonly removed = new Set<string>()
  private readonly addedPaths = new Set<string>()

  constructor(private readonly source: EntrySource) {}

  async paths(): Promise<readonly string[]> {
    const base = (await this.source.paths()).filter((path) => !this.removed.has(path))
    return [...base, ...this.addedPaths, ...this.binaryOverlay.keys()]
  }

  async has(path: string): Promise<boolean> {
    if (this.removed.has(path)) return false
    if (this.overlay.has(path) || this.binaryOverlay.has(path)) return true
    return this.source.has(path)
  }

  async readText(path: string): Promise<string> {
    if (!this.removed.has(path)) {
      const pending = this.overlay.get(path)
      if (pending !== undefined) return pending
      if (await this.source.has(path)) return this.source.readText(path)
    }
    throw new Error(`Workbook is missing ${path}.`)
  }

  write(path: string, content: string): void {
    if (this.removed.has(path)) throw new Error(`Cannot write removed entry ${path}.`)
    this.overlay.set(path, content)
  }

  add(path: string, content: string): void {
    this.addedPaths.add(path)
    this.overlay.set(path, content)
  }

  addBinary(path: string, bytes: Uint8Array): void {
    if (this.removed.has(path)) throw new Error(`Cannot write removed entry ${path}.`)
    this.binaryOverlay.set(path, bytes)
  }

  remove(path: string): void {
    this.overlay.delete(path)
    if (!this.addedPaths.delete(path)) this.removed.add(path)
  }

  async canPatch(path: string): Promise<boolean> {
    if (this.overlay.has(path)) return true
    return this.source.canPatch?.(path) ?? true
  }

  async containsText(path: string, needle: string): Promise<boolean> {
    const pending = this.overlay.get(path)
    if (pending !== undefined) return pending.includes(needle)
    if (!this.source.containsText) {
      throw new Error(`Cannot scan ${path} for references.`)
    }
    return this.source.containsText(path, needle)
  }

  toPlan(touchedEntries: ReadonlySet<string>): MutationPlan {
    const replaced = new Map<string, string>()
    const added = new Map<string, string>()
    for (const [path, content] of this.overlay) {
      if (this.addedPaths.has(path)) added.set(path, content)
      else replaced.set(path, content)
    }
    return {
      replaced,
      added,
      addedBinary: new Map(this.binaryOverlay),
      removedEntries: [...this.removed].sort(),
      addedEntries: [...this.addedPaths, ...this.binaryOverlay.keys()].sort(),
      touchedEntries: [...touchedEntries].sort(),
    }
  }
}

const DEFAULT_STYLESHEET_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill></fills>' +
  '<borders count="1"><border/></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>'

const STYLES_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles'
const THEME_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme'
const STYLES_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml'
const SHEET_FORMAT_METADATA_PATH = 'xl/cata/sheet-format-metadata.json'
const SHEET_FORMAT_METADATA_REL_TYPE = 'https://cata.office/relationships/sheet-format-metadata'
const SHEET_FORMAT_METADATA_CONTENT_TYPE = 'application/vnd.cata.sheet-format-metadata+json'
const MAX_SHEET_FORMAT_METADATA_BYTES = 4_194_304
const MAX_METADATA_FILTERS = 1_024
const MAX_METADATA_VALIDATION_RULES = 4_096
const MAX_METADATA_CONDITIONAL_FORMAT_RULES = 4_096
const MAX_METADATA_VALIDATION_TARGETS = 16_384
const MAX_METADATA_OPTIONS = 16_384
const MAX_METADATA_STRING_BYTES = 1_048_576
const MAX_METADATA_OWNERSHIP_ROWS = 131_072
const METADATA_RGB = /^#[0-9A-Fa-f]{6}$/
const METADATA_UTF8 = new TextEncoder()

interface HyperlinkIdentity {
  readonly sheetId: string
  readonly address: string
  readonly id: string
}

interface SheetFormatMetadata {
  readonly version: 1
  readonly hyperlinks: readonly HyperlinkIdentity[]
  readonly filters?: readonly { readonly sheetId: string; readonly filter: SheetAutoFilterState }[]
  readonly dataValidations?: readonly SheetDataValidationState[]
  readonly conditionalFormats?: readonly {
    readonly sheetId: string
    readonly ids: readonly string[]
  }[]
  readonly pivotTables?: readonly {
    readonly sheetId: string
    readonly pivots: readonly PivotIdentityMetadata[]
  }[]
  readonly [key: string]: unknown
}

export interface SheetFormatMetadataState {
  readonly filters: readonly { readonly sheetId: string; readonly filter: SheetAutoFilterState }[]
  readonly dataValidations: readonly SheetDataValidationState[]
  readonly conditionalFormats: readonly {
    readonly sheetId: string
    readonly ids: readonly string[]
  }[]
  readonly pivotTables: readonly {
    readonly sheetId: string
    readonly pivots: readonly PivotIdentityMetadata[]
  }[]
}

async function addDefaultStylesheet(
  pkg: PackageEditor,
  touchedEntries: Set<string>,
): Promise<void> {
  const stylesPath = 'xl/styles.xml'
  pkg.add(stylesPath, DEFAULT_STYLESHEET_XML)
  touchedEntries.add(stylesPath)

  const relationshipsPath = 'xl/_rels/workbook.xml.rels'
  const relationships = await pkg.readText(relationshipsPath)
  if (!relationships.includes(`Type="${STYLES_REL_TYPE}"`)) {
    const relationshipId = allocateRelationshipIds(relationships, 1)[0]!
    const relationship =
      `<Relationship Id="${relationshipId}" ` + `Type="${STYLES_REL_TYPE}" Target="styles.xml"/>`
    pkg.write(
      relationshipsPath,
      relationships.replace('</Relationships>', `${relationship}</Relationships>`),
    )
    touchedEntries.add(relationshipsPath)
  }

  const contentTypesPath = '[Content_Types].xml'
  const contentTypes = await pkg.readText(contentTypesPath)
  if (!contentTypes.includes('PartName="/xl/styles.xml"')) {
    const override = `<Override PartName="/xl/styles.xml" ContentType="${STYLES_CONTENT_TYPE}"/>`
    pkg.write(contentTypesPath, contentTypes.replace('</Types>', `${override}</Types>`))
    touchedEntries.add(contentTypesPath)
  }
}

export async function createBufferEntrySource(buffer: Buffer): Promise<EntrySource> {
  const zip = await loadSafeZip(buffer)
  return {
    paths: async () =>
      Object.entries(zip.files)
        .filter(([, file]) => !file.dir)
        .map(([path]) => path),
    has: async (path) => zip.file(path) !== null,
    uncompressedSize: async (path) => {
      const entry = zip.file(path) as unknown as {
        readonly _data?: { readonly uncompressedSize?: number }
      } | null
      return entry?._data?.uncompressedSize
    },
    readText: (path) => readTextEntry(zip, path),
    readBinary: async (path) => {
      const entry = zip.file(path)
      if (entry === null) throw new Error(`Workbook is missing ${path}.`)
      return new Uint8Array(await entry.async('uint8array'))
    },
  }
}

function deferredMoveIndex(
  value: number,
  start: number,
  count: number,
  destination: number,
): number {
  if (destination >= start && destination <= start + count) return value
  if (value >= start && value < start + count) {
    return destination < start
      ? destination + (value - start)
      : destination - count + (value - start)
  }
  if (destination < start && value >= destination && value < start) return value + count
  if (destination > start && value >= start + count && value < destination) return value - count
  return value
}

function deferredCoordinateMoves(
  operation: DeferredStructureOperation,
  row: number,
  column: number,
): boolean {
  if (operation.kind === 'move-dimension') {
    const coordinate = operation.dimension === 'row' ? row : column
    return (
      deferredMoveIndex(coordinate, operation.index, operation.count, operation.destination) !==
      coordinate
    )
  }
  if (operation.dimension === 'row') {
    return (
      column >= operation.bounds.startColumn &&
      column <= operation.bounds.endColumn &&
      row >= operation.bounds.startRow
    )
  }
  return (
    row >= operation.bounds.startRow &&
    row <= operation.bounds.endRow &&
    column >= operation.bounds.startColumn
  )
}

function deferredRangeMoves(operation: DeferredStructureOperation, bounds: RangeBounds): boolean {
  if (operation.kind !== 'move-dimension') {
    return operation.dimension === 'row'
      ? bounds.endColumn >= operation.bounds.startColumn &&
          bounds.startColumn <= operation.bounds.endColumn &&
          bounds.endRow >= operation.bounds.startRow
      : bounds.endRow >= operation.bounds.startRow &&
          bounds.startRow <= operation.bounds.endRow &&
          bounds.endColumn >= operation.bounds.startColumn
  }
  if (
    operation.destination >= operation.index &&
    operation.destination <= operation.index + operation.count
  ) {
    return false
  }
  const changedStart = Math.min(operation.index, operation.destination)
  const changedEnd =
    operation.destination < operation.index
      ? operation.index + operation.count - 1
      : operation.destination - 1
  const rangeStart = operation.dimension === 'row' ? bounds.startRow : bounds.startColumn
  const rangeEnd = operation.dimension === 'row' ? bounds.endRow : bounds.endColumn
  return rangeEnd >= changedStart && rangeStart <= changedEnd
}

function parseWorksheetReference(reference: string): readonly RangeBounds[] | undefined {
  const ranges: RangeBounds[] = []
  for (const token of reference.trim().split(/\s+/)) {
    if (token === '') continue
    try {
      ranges.push(parseRange(token.replace(/\$/g, '')))
    } catch {
      return undefined
    }
  }
  return ranges
}

type SafetyXmlNode = Record<string, unknown>

const safetyXmlParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  removeNSPrefix: true,
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
})

function safetyXmlNodes(xml: string, partName: string): readonly SafetyXmlNode[] {
  if (XMLValidator.validate(xml) !== true) {
    throw new Error(`${partName} is not valid XML and cannot be checked for structure safety`)
  }
  const parsed: unknown = safetyXmlParser.parse(xml)
  if (!Array.isArray(parsed)) {
    throw new Error(`${partName} has an unsupported XML shape`)
  }
  return parsed as SafetyXmlNode[]
}

function safetyNodeName(node: SafetyXmlNode): string | undefined {
  return Object.keys(node).find((name) => name !== ':@' && name !== '#text')
}

function safetyNodeChildren(node: SafetyXmlNode): readonly SafetyXmlNode[] {
  const name = safetyNodeName(node)
  const children = name === undefined ? undefined : node[name]
  return Array.isArray(children) ? (children as SafetyXmlNode[]) : []
}

function safetyNodeAttributes(node: SafetyXmlNode): Readonly<Record<string, string>> {
  const attributes = node[':@']
  if (attributes === null || typeof attributes !== 'object' || Array.isArray(attributes)) return {}
  return attributes as Readonly<Record<string, string>>
}

function visitSafetyNodes(
  roots: readonly SafetyXmlNode[],
  visitor: (node: SafetyXmlNode, name: string) => void,
): void {
  const visit = (nodes: readonly SafetyXmlNode[]): void => {
    for (const node of nodes) {
      const name = safetyNodeName(node)
      if (name !== undefined) visitor(node, name)
      visit(safetyNodeChildren(node))
    }
  }
  visit(roots)
}

function safetyNodeText(node: SafetyXmlNode): string {
  let text = ''
  for (const child of safetyNodeChildren(node)) {
    if ('#text' in child) text += String(child['#text'])
    else text += safetyNodeText(child)
  }
  return text
}

function parsedStyleIndex(raw: string): number {
  if (!/^\+?[0-9]+$/.test(raw)) {
    throw new Error('styled rectangular structure changes are not yet supported')
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('styled rectangular structure changes are not yet supported')
  }
  return value
}

function positiveXmlIndex(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value - 1 : undefined
}

function deferredAxisRangeMoves(
  operation: DeferredStructureOperation,
  axis: 'row' | 'col',
  start: number,
  end: number,
): boolean {
  if (operation.dimension !== axis) return false
  if (operation.kind !== 'move-dimension') {
    const boundary = axis === 'row' ? operation.bounds.startRow : operation.bounds.startColumn
    return end >= boundary
  }
  if (
    operation.destination >= operation.index &&
    operation.destination <= operation.index + operation.count
  ) {
    return false
  }
  const changedStart = Math.min(operation.index, operation.destination)
  const changedEnd =
    operation.destination < operation.index
      ? operation.index + operation.count - 1
      : operation.destination - 1
  return end >= changedStart && start <= changedEnd
}

const REFERENCED_WORKSHEET_ELEMENTS = new Set([
  'mergeCell',
  'hyperlink',
  'autoFilter',
  'sortState',
  'conditionalFormatting',
  'dataValidation',
  'protectedRange',
  'ignoredError',
])

const INDIRECT_WORKSHEET_ELEMENTS = new Set([
  'drawing',
  'legacyDrawing',
  'legacyDrawingHF',
  'picture',
  'oleObjects',
  'controls',
  'tableParts',
  'pivotTableParts',
  'extLst',
])

interface IndexedStyledCell {
  readonly rawStyle: string
  readonly coordinate: { readonly row: number; readonly column: number } | undefined
}

interface IndexedStyledAxisRange {
  readonly rawStyle: string
  readonly start: number | undefined
  readonly end: number | undefined
}

interface DeferredWorksheetSafetyIndex {
  readonly styledCells: readonly IndexedStyledCell[]
  readonly styledRows: readonly IndexedStyledAxisRange[]
  readonly styledColumns: readonly IndexedStyledAxisRange[]
  readonly coordinateReferences: readonly (readonly RangeBounds[] | undefined)[]
  readonly hasIndirectCoordinateElements: boolean
}

function buildDeferredWorksheetSafetyIndex(
  roots: readonly SafetyXmlNode[],
): DeferredWorksheetSafetyIndex {
  const styledCells: IndexedStyledCell[] = []
  const styledRows: IndexedStyledAxisRange[] = []
  const styledColumns: IndexedStyledAxisRange[] = []
  const coordinateReferences: Array<readonly RangeBounds[] | undefined> = []
  let hasIndirectCoordinateElements = false

  // Walk the complete XML tree exactly once. Every operation below works on
  // this compact index rather than recursively rescanning the worksheet.
  visitSafetyNodes(roots, (node, name) => {
    const attributes = safetyNodeAttributes(node)
    if (name === 'c' && attributes.s !== undefined) {
      let coordinate: IndexedStyledCell['coordinate']
      try {
        coordinate =
          attributes.r === undefined ? undefined : parseAddress(attributes.r.replace(/\$/g, ''))
      } catch {
        coordinate = undefined
      }
      styledCells.push({ rawStyle: attributes.s, coordinate })
    }
    if (name === 'row' && attributes.s !== undefined) {
      const row = positiveXmlIndex(attributes.r)
      styledRows.push({ rawStyle: attributes.s, start: row, end: row })
    }
    if (name === 'col' && attributes.style !== undefined) {
      styledColumns.push({
        rawStyle: attributes.style,
        start: positiveXmlIndex(attributes.min),
        end: positiveXmlIndex(attributes.max),
      })
    }
    if (REFERENCED_WORKSHEET_ELEMENTS.has(name)) {
      const reference = attributes.ref ?? attributes.sqref
      if (reference !== undefined) {
        coordinateReferences.push(parseWorksheetReference(reference))
      }
    }
    if (INDIRECT_WORKSHEET_ELEMENTS.has(name)) hasIndirectCoordinateElements = true
  })

  return {
    styledCells,
    styledRows,
    styledColumns,
    coordinateReferences,
    hasIndirectCoordinateElements,
  }
}

function deferredOperationIsNoOp(operation: DeferredStructureOperation): boolean {
  return (
    operation.kind === 'move-dimension' &&
    operation.destination >= operation.index &&
    operation.destination <= operation.index + operation.count
  )
}

function assertExplicitDefaultsDoNotOverrideInheritedStyles(
  ranges: readonly IndexedStyledAxisRange[],
  coordinates: ReadonlySet<number>,
): void {
  if (coordinates.size === 0) return
  const sortedCoordinates = [...coordinates].sort((left, right) => left - right)
  for (const range of ranges) {
    const start = range.start
    const end = range.end
    if (start === undefined || end === undefined || end < start) {
      throw new Error('styled rectangular structure changes are not yet supported')
    }
    let low = 0
    let high = sortedCoordinates.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (sortedCoordinates[middle]! < start) low = middle + 1
      else high = middle
    }
    if (
      low < sortedCoordinates.length &&
      sortedCoordinates[low]! <= end &&
      parsedStyleIndex(range.rawStyle) !== 0
    ) {
      throw new Error('styled rectangular structure changes are not yet supported')
    }
  }
}

function assertDeferredWorksheetSafe(
  worksheetXml: string,
  operations: readonly DeferredStructureOperation[],
): void {
  const roots = safetyXmlNodes(worksheetXml, 'worksheet')
  const index = buildDeferredWorksheetSafetyIndex(roots)
  const explicitDefaultRowsNeedingInheritedStyle = new Set<number>()
  const explicitDefaultColumnsNeedingInheritedStyle = new Set<number>()

  for (const cell of index.styledCells) {
    const coordinate = cell.coordinate
    if (coordinate === undefined) {
      throw new Error('styled rectangular structure changes are not yet supported')
    }
    let moves = false
    let movesHorizontally = false
    let movesVertically = false
    for (const operation of operations) {
      if (!deferredCoordinateMoves(operation, coordinate.row, coordinate.column)) continue
      moves = true
      if (operation.dimension === 'col') movesHorizontally = true
      else movesVertically = true
    }
    if (!moves) continue
    if (parsedStyleIndex(cell.rawStyle) !== 0) {
      throw new Error('styled rectangular structure changes are not yet supported')
    }
    if (movesHorizontally) explicitDefaultRowsNeedingInheritedStyle.add(coordinate.row)
    if (movesVertically) explicitDefaultColumnsNeedingInheritedStyle.add(coordinate.column)
  }
  assertExplicitDefaultsDoNotOverrideInheritedStyles(
    index.styledRows,
    explicitDefaultRowsNeedingInheritedStyle,
  )
  assertExplicitDefaultsDoNotOverrideInheritedStyles(
    index.styledColumns,
    explicitDefaultColumnsNeedingInheritedStyle,
  )

  for (const [dimension, ranges] of [
    ['row', index.styledRows],
    ['col', index.styledColumns],
  ] as const) {
    const dimensionOperations = operations.filter((operation) => operation.dimension === dimension)
    if (dimensionOperations.length === 0) continue
    for (const range of ranges) {
      const start = range.start
      const end = range.end
      if (start === undefined || end === undefined || end < start) {
        throw new Error('styled rectangular structure changes are not yet supported')
      }
      if (
        dimensionOperations.some((operation) =>
          deferredAxisRangeMoves(operation, dimension, start, end),
        ) &&
        parsedStyleIndex(range.rawStyle) !== 0
      ) {
        throw new Error('styled rectangular structure changes are not yet supported')
      }
    }
  }

  for (const ranges of index.coordinateReferences) {
    if (
      ranges === undefined ||
      operations.some((operation) => ranges.some((range) => deferredRangeMoves(operation, range)))
    ) {
      throw new Error(
        'coordinate-bearing worksheet constructs are not yet supported for rectangular structure changes',
      )
    }
  }
  if (
    index.hasIndirectCoordinateElements &&
    operations.some((operation) => !deferredOperationIsNoOp(operation))
  ) {
    throw new Error(
      'coordinate-bearing worksheet constructs are not yet supported for rectangular structure changes',
    )
  }
}

const XLSX_MAX_ROW = 1_048_575
const XLSX_MAX_COLUMN = 16_383

function parseFormulaReferenceBounds(token: string): RangeBounds | undefined {
  const normalized = token.replace(/\$/g, '').toUpperCase()
  const columns = /^([A-Z]{1,3}):([A-Z]{1,3})$/.exec(normalized)
  if (columns?.[1] !== undefined && columns[2] !== undefined) {
    const startColumn = columnIndex(columns[1])
    const endColumn = columnIndex(columns[2])
    return {
      startRow: 0,
      endRow: XLSX_MAX_ROW,
      startColumn: Math.min(startColumn, endColumn),
      endColumn: Math.max(startColumn, endColumn),
    }
  }
  const rows = /^([1-9][0-9]*):([1-9][0-9]*)$/.exec(normalized)
  if (rows?.[1] !== undefined && rows[2] !== undefined) {
    const first = Number(rows[1]) - 1
    const second = Number(rows[2]) - 1
    if (
      !Number.isSafeInteger(first) ||
      !Number.isSafeInteger(second) ||
      first > XLSX_MAX_ROW ||
      second > XLSX_MAX_ROW
    ) {
      return undefined
    }
    return {
      startRow: Math.min(first, second),
      endRow: Math.max(first, second),
      startColumn: 0,
      endColumn: XLSX_MAX_COLUMN,
    }
  }
  try {
    return parseRange(normalized)
  } catch {
    return undefined
  }
}

function definedNameFormulaIsAffected(
  formula: string,
  localSheetName: string | undefined,
  sheetNames: readonly string[],
  operations: readonly DeferredStructureOperation[],
): boolean {
  let affected = false
  const qualifiersComplete = visitFormulaQualifiers(formula, (qualifier, token) => {
    if (affected || qualifier.external) return
    const actualSheetNames = sheetNames.filter((sheetName) =>
      qualifier.endpoints.some((endpoint) => sheetNamesEqual(endpoint, sheetName)),
    )
    const candidates = operations.filter((operation) =>
      actualSheetNames.some((sheetName) => sheetNamesEqual(operation.sheetName, sheetName)),
    )
    if (candidates.length === 0) return
    const bounds = token === undefined ? undefined : parseFormulaReferenceBounds(token)
    if (
      bounds === undefined ||
      candidates.some((operation) => deferredRangeMoves(operation, bounds))
    ) {
      affected = true
    }
  })
  if (!qualifiersComplete) return true
  if (affected) return true

  const referencesComplete = visitFormulaReferences(formula, ({ qualifier, token }) => {
    if (affected || qualifier !== undefined) return
    const bounds = parseFormulaReferenceBounds(token)
    const candidates =
      localSheetName !== undefined
        ? operations.filter((operation) => sheetNamesEqual(operation.sheetName, localSheetName))
        : operations
    if (
      bounds === undefined ||
      candidates.some((operation) => deferredRangeMoves(operation, bounds))
    )
      affected = candidates.length > 0
  })
  return !referencesComplete || affected
}

function assertDeferredDefinedNamesSafe(
  workbookXml: string,
  operations: readonly DeferredStructureOperation[],
): void {
  const roots = safetyXmlNodes(workbookXml, 'xl/workbook.xml')
  const sheetNames: Array<string | undefined> = []
  const definedNames: Array<{
    readonly formula: string
    readonly localSheetId: string | undefined
  }> = []

  // As with worksheets, parse once and build all workbook safety metadata in
  // one recursive pass; the number of pending operations does not rescan XML.
  visitSafetyNodes(roots, (node, name) => {
    const attributes = safetyNodeAttributes(node)
    if (name === 'sheet') sheetNames.push(attributes.name)
    if (name === 'definedName') {
      definedNames.push({
        formula: safetyNodeText(node),
        localSheetId: attributes.localSheetId,
      })
    }
  })

  const actualSheetNames = sheetNames.filter(
    (sheetName): sheetName is string => sheetName !== undefined,
  )
  for (const definedName of definedNames) {
    const localSheetIndex =
      definedName.localSheetId === undefined ? undefined : Number(definedName.localSheetId)
    const localSheetName =
      localSheetIndex !== undefined && Number.isSafeInteger(localSheetIndex) && localSheetIndex >= 0
        ? sheetNames[localSheetIndex]
        : undefined
    if (
      definedNameFormulaIsAffected(
        definedName.formula,
        localSheetName,
        actualSheetNames,
        operations,
      )
    ) {
      throw new Error(
        'defined names affected by rectangular structure changes are not yet supported',
      )
    }
  }
}

/// The final-cell overlay deliberately keeps the style at each destination
/// address. Raw worksheet inspection therefore gates deferred structure
/// changes before any package bytes are committed: a non-default cell style
/// or coordinate-bearing construct must never be silently left behind.
// Safety checks compare indexed worksheet/workbook entries with pending
// operations. Cap the latter before parsing so worst-case comparison work is
// bounded while leaving normal interactive batches ample headroom.
const MAX_DEFERRED_STRUCTURE_SAFETY_OPERATIONS = 256

export async function assertDeferredStructureChangesSafe(
  source: Buffer,
  operations: readonly DeferredStructureOperation[],
): Promise<void> {
  if (operations.length === 0) return
  if (operations.length > MAX_DEFERRED_STRUCTURE_SAFETY_OPERATIONS) {
    throw new Error('deferred structure safety operation limit exceeded')
  }
  const reader = await createBufferEntrySource(source)
  assertDeferredDefinedNamesSafe(await reader.readText('xl/workbook.xml'), operations)
  const bySheet = new Map<string, DeferredStructureOperation[]>()
  for (const operation of operations) {
    const pending = bySheet.get(operation.sheetName) ?? []
    pending.push(operation)
    bySheet.set(operation.sheetName, pending)
  }
  for (const [sheetName, sheetOperations] of bySheet) {
    const worksheetPath = await resolveWorksheetPath(reader, sheetName)
    assertDeferredWorksheetSafe(await reader.readText(worksheetPath), sheetOperations)
  }
}

/// In-memory assembler: applies a plan onto the source buffer with JSZip.
/// Every entry is recompressed, so it stays subject to the whole-package
/// decompression limit — the sidecar streaming assembler is the large-file
/// path.
export async function assembleWithJsZip(source: Buffer, plan: MutationPlan): Promise<XlsxMutation> {
  const zip = await loadSafeZip(source)
  const beforeEntries = await inventoryXlsx(source)
  for (const path of plan.removedEntries) zip.remove(path)
  for (const [path, content] of plan.replaced) zip.file(path, content, { createFolders: false })
  for (const [path, content] of plan.added) zip.file(path, content, { createFolders: false })
  for (const [path, bytes] of plan.addedBinary) zip.file(path, bytes, { createFolders: false })
  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })
  return {
    buffer,
    touchedEntries: plan.touchedEntries,
    removedEntries: plan.removedEntries,
    addedEntries: plan.addedEntries,
    beforeEntries,
    afterEntries: await inventoryXlsx(buffer),
  }
}

async function resolveWorkbookRelatedPart(
  reader: Pick<EntrySource, 'has' | 'readText'>,
  relationshipType: string,
): Promise<string | undefined> {
  const relsPath = 'xl/_rels/workbook.xml.rels'
  if (!(await reader.has(relsPath))) return undefined
  const relationships = await reader.readText(relsPath)
  let resolved: string | undefined
  for (const match of relationships.matchAll(/<Relationship\b[^>]*\/?>/g)) {
    const element = match[0]
    if (readXmlAttribute(element, 'Type') !== relationshipType) continue
    if (readXmlAttribute(element, 'TargetMode') === 'External') {
      throw new Error(`external workbook relationship ${relationshipType} is not supported`)
    }
    const target = readXmlAttribute(element, 'Target')
    if (target === undefined)
      throw new Error(`workbook relationship ${relationshipType} has no target`)
    const path = resolveRelTarget('xl/workbook.xml', decodeXmlText(target))
    if (!(await reader.has(path))) {
      throw new Error(`workbook relationship ${relationshipType} targets missing part ${path}`)
    }
    if (resolved !== undefined) {
      throw new Error(`workbook relationship ${relationshipType} must be unique`)
    }
    resolved = path
  }
  return resolved
}

async function readSheetFormatMetadata(
  reader: Pick<EntrySource, 'has' | 'readText' | 'uncompressedSize'>,
): Promise<SheetFormatMetadata | undefined> {
  const path = await resolveWorkbookRelatedPart(reader, SHEET_FORMAT_METADATA_REL_TYPE)
  if (path === undefined) return undefined
  if (path !== SHEET_FORMAT_METADATA_PATH) {
    throw new Error(`sheet format metadata relationship targets unsupported part ${path}`)
  }
  const contentTypes = await reader.readText('[Content_Types].xml')
  const registrations = [...contentTypes.matchAll(/<Override\b[^>]*\/?>/g)].filter(
    (match) => readXmlAttribute(match[0], 'PartName') === `/${SHEET_FORMAT_METADATA_PATH}`,
  )
  if (
    registrations.length !== 1 ||
    readXmlAttribute(registrations[0]![0], 'ContentType') !== SHEET_FORMAT_METADATA_CONTENT_TYPE
  )
    throw new Error('sheet format metadata content type registration must be unique and valid')
  const declaredSize = await reader.uncompressedSize?.(path)
  if (declaredSize !== undefined && declaredSize > MAX_SHEET_FORMAT_METADATA_BYTES)
    throw new Error('sheet format metadata exceeds the metadata byte budget')
  const metadataText = await reader.readText(path)
  if (METADATA_UTF8.encode(metadataText).byteLength > MAX_SHEET_FORMAT_METADATA_BYTES)
    throw new Error('sheet format metadata exceeds the metadata byte budget')
  let raw: unknown
  try {
    raw = JSON.parse(metadataText)
  } catch {
    throw new Error('sheet format metadata is not valid JSON')
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('sheet format metadata root must be an object')
  }
  const record = raw as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.hyperlinks)) {
    throw new Error('sheet format metadata has an unsupported schema')
  }
  const hyperlinks: HyperlinkIdentity[] = []
  const keys = new Set<string>()
  const ids = new Set<string>()
  for (const entry of record.hyperlinks) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('sheet format hyperlink identity is malformed')
    }
    const identity = entry as Record<string, unknown>
    const serial =
      typeof identity.id === 'string' && /^link-[1-9][0-9]*$/.test(identity.id)
        ? Number(identity.id.slice(5))
        : undefined
    if (
      typeof identity.sheetId !== 'string' ||
      identity.sheetId.length === 0 ||
      typeof identity.address !== 'string' ||
      typeof identity.id !== 'string' ||
      serial === undefined ||
      !Number.isSafeInteger(serial) ||
      serial >= Number.MAX_SAFE_INTEGER
    ) {
      throw new Error('sheet format hyperlink identity is malformed')
    }
    const address = identity.address.toUpperCase()
    const coordinate = parseAddress(address)
    if (coordinate.row > 1_048_575 || coordinate.column > 16_383) {
      throw new Error('sheet format hyperlink metadata address is outside the OOXML grid')
    }
    const key = `${identity.sheetId}\0${address}`
    if (keys.has(key) || ids.has(identity.id)) {
      throw new Error('sheet format hyperlink identities must be unique')
    }
    keys.add(key)
    ids.add(identity.id)
    hyperlinks.push({ sheetId: identity.sheetId, address, id: identity.id })
  }
  const filters = record.filters === undefined ? [] : parseFilterMetadata(record.filters)
  const dataValidations =
    record.dataValidations === undefined ? [] : parseValidationMetadata(record.dataValidations)
  const conditionalFormats =
    record.conditionalFormats === undefined
      ? []
      : parseConditionalFormatMetadata(record.conditionalFormats)
  const pivotTables =
    record.pivotTables === undefined ? [] : parsePivotIdentityMetadata(record.pivotTables)
  return {
    ...record,
    version: 1,
    hyperlinks,
    filters,
    dataValidations,
    conditionalFormats,
    pivotTables,
  }
}

function parsePivotIdentityMetadata(
  value: unknown,
): NonNullable<SheetFormatMetadata['pivotTables']> {
  if (!Array.isArray(value)) throw new Error('sheet pivot identity metadata is malformed')
  const sheetIds = new Set<string>()
  const ids = new Set<string>()
  let count = 0
  return value.map((raw) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('sheet pivot identity metadata is malformed')
    }
    const entry = raw as Record<string, unknown>
    if (
      typeof entry.sheetId !== 'string' ||
      entry.sheetId.length === 0 ||
      sheetIds.has(entry.sheetId) ||
      !Array.isArray(entry.pivots)
    ) {
      throw new Error('sheet pivot identity metadata is malformed')
    }
    sheetIds.add(entry.sheetId)
    const names = new Set<string>()
    const pivots = entry.pivots.map((candidate) => {
      if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
        throw new Error('sheet pivot identity metadata is malformed')
      }
      const identity = candidate as Record<string, unknown>
      if (
        typeof identity.id !== 'string' ||
        identity.id.length === 0 ||
        identity.id.length > 255 ||
        ids.has(identity.id) ||
        typeof identity.name !== 'string' ||
        identity.name.length === 0 ||
        identity.name.length > 255 ||
        names.has(identity.name)
      ) {
        throw new Error('sheet pivot identities must be unique and non-empty')
      }
      ids.add(identity.id)
      names.add(identity.name)
      count += 1
      if (count > 4_096) throw new Error('sheet pivot identity count exceeds the metadata budget')
      return { id: identity.id, name: identity.name }
    })
    return { sheetId: entry.sheetId, pivots }
  })
}

function parseConditionalFormatMetadata(
  value: unknown,
): NonNullable<SheetFormatMetadata['conditionalFormats']> {
  if (!Array.isArray(value))
    throw new Error('sheet format conditional-format metadata is malformed')
  const sheetIds = new Set<string>()
  const ruleIds = new Set<string>()
  let count = 0
  return value.map((raw) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('sheet format conditional-format metadata is malformed')
    }
    const entry = raw as Record<string, unknown>
    if (
      typeof entry.sheetId !== 'string' ||
      entry.sheetId.length === 0 ||
      sheetIds.has(entry.sheetId) ||
      !Array.isArray(entry.ids) ||
      entry.ids.length === 0
    ) {
      throw new Error('sheet format conditional-format metadata is malformed')
    }
    sheetIds.add(entry.sheetId)
    count += entry.ids.length
    if (count > MAX_METADATA_CONDITIONAL_FORMAT_RULES) {
      throw new Error('sheet format conditional-format count exceeds the metadata budget')
    }
    const ids = entry.ids.map((id) => {
      if (typeof id !== 'string' || !/^cf-[1-9][0-9]*$/.test(id) || ruleIds.has(id)) {
        throw new Error('sheet format conditional-format identities must be unique and valid')
      }
      ruleIds.add(id)
      return id
    })
    return { sheetId: entry.sheetId, ids }
  })
}

function metadataRange(value: unknown, label: string): RangeBounds {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} is malformed`)
  }
  const range = value as Record<string, unknown>
  const numbers = ['startRow', 'startColumn', 'endRow', 'endColumn'].map((key) => range[key])
  if (
    numbers.some((number) => !Number.isSafeInteger(number) || Number(number) < 0) ||
    Number(range.endRow) < Number(range.startRow) ||
    Number(range.endColumn) < Number(range.startColumn) ||
    Number(range.endRow) > 1_048_575 ||
    Number(range.endColumn) > 16_383
  )
    throw new Error(`${label} is malformed`)
  return range as unknown as RangeBounds
}

function parseFilterMetadata(value: unknown): NonNullable<SheetFormatMetadata['filters']> {
  if (!Array.isArray(value)) throw new Error('sheet format filter metadata is malformed')
  if (value.length > MAX_METADATA_FILTERS)
    throw new Error('sheet format filter count exceeds the metadata budget')
  const seen = new Set<string>()
  let ownershipRows = 0
  let visibleValues = 0
  let stringBytes = 0
  return value.map((raw) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('sheet format filter metadata is malformed')
    }
    const entry = raw as Record<string, unknown>
    const filter = entry.filter
    if (
      typeof entry.sheetId !== 'string' ||
      entry.sheetId.length === 0 ||
      filter === null ||
      typeof filter !== 'object' ||
      Array.isArray(filter)
    )
      throw new Error('sheet format filter metadata is malformed')
    if (seen.has(entry.sheetId)) throw new Error('sheet format filter metadata must be unique')
    seen.add(entry.sheetId)
    const state = filter as Record<string, unknown>
    if (
      typeof state.id !== 'string' ||
      state.id.length === 0 ||
      !Array.isArray(state.columns) ||
      !Array.isArray(state.manualHiddenRows) ||
      !Array.isArray(state.filterHiddenRows) ||
      state.persistence !== undefined ||
      !state.manualHiddenRows.every(
        (row) => Number.isSafeInteger(row) && Number(row) >= 0 && Number(row) <= 1_048_575,
      ) ||
      !state.filterHiddenRows.every(
        (row) => Number.isSafeInteger(row) && Number(row) >= 0 && Number(row) <= 1_048_575,
      )
    )
      throw new Error('sheet format filter metadata is malformed')
    ownershipRows += state.manualHiddenRows.length + state.filterHiddenRows.length
    if (ownershipRows > MAX_METADATA_OWNERSHIP_ROWS)
      throw new Error('sheet format filter ownership rows exceed the metadata budget')
    const range = metadataRange(state.range, 'sheet format filter range')
    const headerRange = metadataRange(state.headerRange, 'sheet format filter header range')
    if (
      headerRange.startRow < range.startRow ||
      headerRange.endRow > range.endRow ||
      headerRange.startColumn < range.startColumn ||
      headerRange.endColumn > range.endColumn
    )
      throw new Error('sheet format filter header range is outside its declared range')
    const columnIds = new Set<number>()
    for (const rawColumn of state.columns) {
      if (rawColumn === null || typeof rawColumn !== 'object' || Array.isArray(rawColumn))
        throw new Error('sheet format filter metadata is malformed')
      const column = rawColumn as Record<string, unknown>
      if (
        !Number.isSafeInteger(column.column) ||
        Number(column.column) < range.startColumn ||
        Number(column.column) > range.endColumn ||
        columnIds.has(Number(column.column)) ||
        !Array.isArray(column.visibleValues) ||
        !column.visibleValues.every((item) => typeof item === 'string')
      )
        throw new Error('sheet format filter metadata is malformed')
      columnIds.add(Number(column.column))
      visibleValues += column.visibleValues.length
      if (visibleValues > MAX_METADATA_OPTIONS)
        throw new Error('sheet format filter values exceed the metadata budget')
      for (const item of column.visibleValues) {
        stringBytes += METADATA_UTF8.encode(item as string).byteLength
        if (stringBytes > MAX_METADATA_STRING_BYTES)
          throw new Error('sheet format filter strings exceed the metadata budget')
      }
    }
    const manualRows = state.manualHiddenRows as number[]
    const filterRows = state.filterHiddenRows as number[]
    const manualSet = new Set(manualRows)
    if (
      manualSet.size !== manualRows.length ||
      new Set(filterRows).size !== filterRows.length ||
      manualRows.some((row) => row < range.startRow || row > range.endRow) ||
      filterRows.some((row) => row < range.startRow || row > range.endRow) ||
      filterRows.some((row) => row <= headerRange.endRow) ||
      filterRows.some((row) => manualSet.has(row))
    )
      throw new Error('sheet format filter hidden-row ownership is malformed')
    return {
      sheetId: entry.sheetId,
      filter: { ...state, range, headerRange } as unknown as SheetAutoFilterState,
    }
  })
}

function parseValidationMetadata(
  value: unknown,
): NonNullable<SheetFormatMetadata['dataValidations']> {
  if (!Array.isArray(value)) throw new Error('sheet format validation metadata is malformed')
  if (value.length > MAX_METADATA_VALIDATION_RULES)
    throw new Error('sheet format validation rule count exceeds the metadata budget')
  const ids = new Set<string>()
  let targetCount = 0
  let optionCount = 0
  let stringBytes = 0
  const addString = (candidate: unknown): void => {
    if (typeof candidate !== 'string') return
    stringBytes += METADATA_UTF8.encode(candidate).byteLength
    if (stringBytes > MAX_METADATA_STRING_BYTES)
      throw new Error('sheet format validation strings exceed the metadata budget')
  }
  const parsed = value.map((raw) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('sheet format validation metadata is malformed')
    }
    const rule = raw as Record<string, unknown>
    if (
      typeof rule.id !== 'string' ||
      rule.id.length === 0 ||
      ids.has(rule.id) ||
      !['LIST', 'WHOLE', 'DECIMAL', 'DATE', 'TIME', 'TEXT_LENGTH', 'NONE'].includes(
        String(rule.type),
      ) ||
      rule.target === null ||
      typeof rule.target !== 'object' ||
      Array.isArray(rule.target)
    )
      throw new Error('sheet format validation metadata is malformed')
    ids.add(rule.id)
    addString(rule.id)
    addString(rule.formula1)
    addString(rule.formula2)
    const type = String(rule.type) as SheetDataValidationState['type']
    const operators = new Set([
      'between',
      'not_between',
      'equal',
      'not_equal',
      'greater_than',
      'less_than',
      'greater_than_or_equal',
      'less_than_or_equal',
    ])
    if (type === 'LIST') {
      if (
        typeof rule.formula1 !== 'string' ||
        rule.formula1.length === 0 ||
        (rule.listFormulaKind === 'literal' && /["\r\n]/.test(rule.formula1)) ||
        rule.formula2 !== undefined ||
        rule.operator !== undefined ||
        !['literal', 'reference'].includes(String(rule.listFormulaKind))
      )
        throw new Error('sheet format validation metadata is malformed')
    } else if (type !== 'NONE') {
      if (
        typeof rule.operator !== 'string' ||
        !operators.has(rule.operator) ||
        typeof rule.formula1 !== 'string' ||
        rule.formula1.length === 0 ||
        (rule.operator === 'between' || rule.operator === 'not_between') !==
          (typeof rule.formula2 === 'string' && rule.formula2.length > 0) ||
        rule.listFormulaKind !== undefined ||
        rule.selectOptions !== undefined
      )
        throw new Error('sheet format validation metadata is malformed')
    } else if (
      rule.operator !== undefined ||
      rule.formula1 !== undefined ||
      rule.formula2 !== undefined ||
      rule.listFormulaKind !== undefined ||
      rule.selectOptions !== undefined
    ) {
      throw new Error('sheet format validation metadata is malformed')
    }
    if (rule.persistence !== undefined)
      throw new Error('sheet format validation metadata is malformed')
    if (rule.selectOptions !== undefined) {
      if (!Array.isArray(rule.selectOptions) || rule.selectOptions.length === 0)
        throw new Error('sheet format validation metadata is malformed')
      optionCount += rule.selectOptions.length
      if (optionCount > MAX_METADATA_OPTIONS)
        throw new Error('sheet format validation option count exceeds the metadata budget')
      const optionIds = new Set<string>()
      const optionTexts: string[] = []
      for (const rawOption of rule.selectOptions) {
        if (rawOption === null || typeof rawOption !== 'object' || Array.isArray(rawOption))
          throw new Error('sheet format validation metadata is malformed')
        const option = rawOption as Record<string, unknown>
        if (
          typeof option.id !== 'string' ||
          option.id.length === 0 ||
          optionIds.has(option.id) ||
          typeof option.text !== 'string' ||
          /[,"\r\n]/.test(option.text) ||
          (option.backgroundColor !== undefined &&
            (typeof option.backgroundColor !== 'string' ||
              !METADATA_RGB.test(option.backgroundColor))) ||
          (option.textColor !== undefined &&
            (typeof option.textColor !== 'string' || !METADATA_RGB.test(option.textColor)))
        )
          throw new Error('sheet format validation metadata is malformed')
        optionIds.add(option.id)
        optionTexts.push(option.text)
        addString(option.id)
        addString(option.text)
        addString(option.backgroundColor)
        addString(option.textColor)
      }
      if (
        type !== 'LIST' ||
        rule.listFormulaKind !== 'literal' ||
        rule.formula1 !== optionTexts.join(',')
      )
        throw new Error('sheet format validation metadata is malformed')
    }
    const target = rule.target as Record<string, unknown>
    if (target.mode === 'range') {
      if (!Array.isArray(target.ranges) || target.ranges.length === 0) {
        throw new Error('sheet format validation target is malformed')
      }
      targetCount += target.ranges.length
      if (targetCount > MAX_METADATA_VALIDATION_TARGETS)
        throw new Error('sheet format validation target budget exceeded')
      const targetKeys = new Set<string>()
      for (const targetRange of target.ranges) {
        if (targetRange === null || typeof targetRange !== 'object' || Array.isArray(targetRange)) {
          throw new Error('sheet format validation target is malformed')
        }
        const record = targetRange as Record<string, unknown>
        if (typeof record.sheetId !== 'string' || record.sheetId.length === 0) {
          throw new Error('sheet format validation target is malformed')
        }
        const bounds = metadataRange(record.bounds, 'sheet format validation range')
        const key = `${record.sheetId}\0${JSON.stringify(bounds)}`
        if (targetKeys.has(key)) throw new Error('sheet format validation targets must be unique')
        targetKeys.add(key)
      }
    } else {
      if (
        target.mode !== 'column' ||
        typeof target.sheetId !== 'string' ||
        target.sheetId.length === 0 ||
        !Array.isArray(target.columns) ||
        target.columns.length === 0 ||
        !Number.isSafeInteger(target.ignoreRows) ||
        Number(target.ignoreRows) < 0 ||
        Number(target.ignoreRows) > 1_048_575 ||
        target.inheritNewRows !== true
      )
        throw new Error('sheet format validation target is malformed')
      targetCount += target.columns.length
      if (targetCount > MAX_METADATA_VALIDATION_TARGETS)
        throw new Error('sheet format validation target budget exceeded')
      const columnKeys = new Set<string>()
      for (const rawColumn of target.columns) {
        if (rawColumn === null || typeof rawColumn !== 'object' || Array.isArray(rawColumn))
          throw new Error('sheet format validation target is malformed')
        const column = rawColumn as Record<string, unknown>
        if (
          !Number.isSafeInteger(column.startColumn) ||
          !Number.isSafeInteger(column.endColumn) ||
          Number(column.startColumn) < 0 ||
          Number(column.endColumn) < Number(column.startColumn) ||
          Number(column.endColumn) > 16_383
        )
          throw new Error('sheet format validation target is malformed')
        const key = `${column.startColumn}:${column.endColumn}`
        if (columnKeys.has(key)) throw new Error('sheet format validation targets must be unique')
        columnKeys.add(key)
      }
    }
    return rule as unknown as SheetDataValidationState
  })
  const rectangles: Array<{ sheetId: string; bounds: RangeBounds }> = []
  for (const rule of parsed) {
    const target = rule.target
    const ranges =
      target.mode === 'range'
        ? target.ranges
        : target.columns.map((column) => ({
            sheetId: target.sheetId,
            bounds: {
              startRow: target.ignoreRows,
              endRow: 1_048_575,
              startColumn: column.startColumn,
              endColumn: column.endColumn,
            },
          }))
    rectangles.push(...ranges)
  }
  assertNoMetadataRectangleOverlaps(rectangles)
  return parsed
}

function assertNoMetadataRectangleOverlaps(
  rectangles: readonly { readonly sheetId: string; readonly bounds: RangeBounds }[],
): void {
  const bySheet = new Map<string, Array<{ readonly bounds: RangeBounds }>>()
  for (const rectangle of rectangles) {
    const entries = bySheet.get(rectangle.sheetId) ?? []
    entries.push(rectangle)
    bySheet.set(rectangle.sheetId, entries)
  }
  for (const entries of bySheet.values()) {
    const coordinates = [
      ...new Set(entries.flatMap(({ bounds }) => [bounds.startColumn, bounds.endColumn])),
    ].sort((left, right) => left - right)
    const indexes = new Map(coordinates.map((coordinate, index) => [coordinate, index]))
    const maximum = new Int32Array(Math.max(1, coordinates.length * 4))
    const lazy = new Int32Array(maximum.length)
    const update = (
      node: number,
      low: number,
      high: number,
      start: number,
      end: number,
      delta: number,
    ): void => {
      if (start <= low && high <= end) {
        maximum[node] = maximum[node]! + delta
        lazy[node] = lazy[node]! + delta
        return
      }
      const middle = Math.floor((low + high) / 2)
      if (start <= middle) update(node * 2, low, middle, start, end, delta)
      if (end > middle) update(node * 2 + 1, middle + 1, high, start, end, delta)
      maximum[node] = lazy[node]! + Math.max(maximum[node * 2]!, maximum[node * 2 + 1]!)
    }
    const query = (node: number, low: number, high: number, start: number, end: number): number => {
      if (start <= low && high <= end) return maximum[node]!
      const middle = Math.floor((low + high) / 2)
      let result = 0
      if (start <= middle) result = Math.max(result, query(node * 2, low, middle, start, end))
      if (end > middle) result = Math.max(result, query(node * 2 + 1, middle + 1, high, start, end))
      return lazy[node]! + result
    }
    const events = entries
      .flatMap(({ bounds }) => [
        { row: bounds.startRow, delta: 1, bounds },
        { row: bounds.endRow + 1, delta: -1, bounds },
      ])
      .sort((left, right) => left.row - right.row || left.delta - right.delta)
    for (const event of events) {
      const start = indexes.get(event.bounds.startColumn)!
      const end = indexes.get(event.bounds.endColumn)!
      if (event.delta > 0 && query(1, 0, coordinates.length - 1, start, end) > 0)
        throw new Error('sheet format validation rules overlap')
      update(1, 0, coordinates.length - 1, start, end, event.delta)
    }
  }
}

async function validateSheetFormatHyperlinkMetadata(
  reader: Pick<EntrySource, 'has' | 'readText'>,
  workbookXml: string,
  metadata: SheetFormatMetadata | undefined,
): Promise<void> {
  if (metadata === undefined || metadata.hyperlinks.length === 0) return
  const sheetIds = new Set<string>()
  const nativeHyperlinks = new Set<string>()
  for (const match of workbookXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const attributes = match[1] ?? ''
    const name = readXmlAttribute(attributes, 'name')
    const sheetNumber = readXmlAttribute(attributes, 'sheetId')
    if (!name || !sheetNumber) continue
    const id = `sheet-${parseOoxmlSheetId(sheetNumber)}`
    sheetIds.add(id)
    const worksheetPath = await resolveWorksheetPath(reader, decodeXmlText(name))
    const worksheetXml = await reader.readText(worksheetPath)
    const relsPath = worksheetPath.replace(/^(xl\/worksheets\/)([^/]+)$/, '$1_rels/$2.rels')
    const hyperlinkRels = (await reader.has(relsPath)) ? await reader.readText(relsPath) : null
    for (const hyperlink of parseWorksheetHyperlinks(worksheetXml, hyperlinkRels)) {
      nativeHyperlinks.add(`${id}\0${hyperlink.address.toUpperCase()}`)
    }
  }
  for (const identity of metadata.hyperlinks) {
    const key = `${identity.sheetId}\0${identity.address}`
    if (!sheetIds.has(identity.sheetId) || !nativeHyperlinks.has(key)) {
      throw new Error('sheet format hyperlink metadata does not match a native hyperlink')
    }
  }
}

async function writeSheetFormatHyperlinkMetadata(
  pkg: PackageEditor,
  identities: readonly HyperlinkIdentity[],
  touchedEntries: Set<string>,
  canonical?: SheetFormatMetadataState,
): Promise<void> {
  const existing = await readSheetFormatMetadata(pkg)
  const hasOtherMetadata = Object.keys(existing ?? {}).some(
    (key) =>
      key !== 'version' &&
      key !== 'hyperlinks' &&
      key !== 'filters' &&
      key !== 'dataValidations' &&
      key !== 'conditionalFormats' &&
      key !== 'pivotTables',
  )
  const filters = canonical?.filters ?? existing?.filters ?? []
  const dataValidations = canonical?.dataValidations ?? existing?.dataValidations ?? []
  const conditionalFormats = canonical?.conditionalFormats ?? existing?.conditionalFormats ?? []
  const pivotTables = canonical?.pivotTables ?? existing?.pivotTables ?? []
  if (
    identities.length === 0 &&
    filters.length === 0 &&
    dataValidations.length === 0 &&
    conditionalFormats.length === 0 &&
    pivotTables.length === 0 &&
    !hasOtherMetadata
  ) {
    if (existing === undefined) return
    pkg.remove(SHEET_FORMAT_METADATA_PATH)
    touchedEntries.add(SHEET_FORMAT_METADATA_PATH)
    const workbookRelsPath = 'xl/_rels/workbook.xml.rels'
    const workbookRels = await pkg.readText(workbookRelsPath)
    const strippedRels = workbookRels.replace(/<Relationship\b[^>]*\/?>/g, (element) =>
      readXmlAttribute(element, 'Type') === SHEET_FORMAT_METADATA_REL_TYPE ? '' : element,
    )
    if (strippedRels !== workbookRels) {
      pkg.write(workbookRelsPath, strippedRels)
      touchedEntries.add(workbookRelsPath)
    }
    const contentTypesPath = '[Content_Types].xml'
    const contentTypes = await pkg.readText(contentTypesPath)
    const strippedTypes = contentTypes.replace(/<Override\b[^>]*\/?>/g, (element) =>
      readXmlAttribute(element, 'PartName') === `/${SHEET_FORMAT_METADATA_PATH}` ? '' : element,
    )
    if (strippedTypes !== contentTypes) {
      pkg.write(contentTypesPath, strippedTypes)
      touchedEntries.add(contentTypesPath)
    }
    return
  }
  if (existing === undefined && (await pkg.has(SHEET_FORMAT_METADATA_PATH))) {
    throw new Error(`workbook contains an unrelated ${SHEET_FORMAT_METADATA_PATH} part`)
  }
  const {
    filters: _staleFilters,
    dataValidations: _staleDataValidations,
    conditionalFormats: _staleConditionalFormats,
    pivotTables: _stalePivotTables,
    ...preservedMetadata
  } = existing ?? { version: 1 as const, hyperlinks: [] }
  const metadata: SheetFormatMetadata = {
    ...preservedMetadata,
    version: 1,
    hyperlinks: [...identities].sort(
      (left, right) =>
        left.sheetId.localeCompare(right.sheetId, 'en') ||
        left.address.localeCompare(right.address, 'en'),
    ),
    ...(filters.length === 0 ? {} : { filters }),
    ...(dataValidations.length === 0 ? {} : { dataValidations }),
    ...(conditionalFormats.length === 0 ? {} : { conditionalFormats }),
    ...(pivotTables.length === 0 ? {} : { pivotTables }),
  }
  const content = JSON.stringify(metadata)
  if (await pkg.has(SHEET_FORMAT_METADATA_PATH)) {
    pkg.write(SHEET_FORMAT_METADATA_PATH, content)
  } else {
    pkg.add(SHEET_FORMAT_METADATA_PATH, content)
  }
  touchedEntries.add(SHEET_FORMAT_METADATA_PATH)

  const workbookRelsPath = 'xl/_rels/workbook.xml.rels'
  const workbookRels = await pkg.readText(workbookRelsPath)
  if (existing === undefined) {
    const relationshipId = allocateRelationshipIds(workbookRels, 1)[0]!
    const relationship =
      `<Relationship Id="${relationshipId}" ` +
      `Type="${SHEET_FORMAT_METADATA_REL_TYPE}" Target="cata/sheet-format-metadata.json"/>`
    pkg.write(
      workbookRelsPath,
      workbookRels.replace('</Relationships>', `${relationship}</Relationships>`),
    )
    touchedEntries.add(workbookRelsPath)
  }

  const contentTypesPath = '[Content_Types].xml'
  const contentTypes = await pkg.readText(contentTypesPath)
  const partName = `/${SHEET_FORMAT_METADATA_PATH}`
  if (existing === undefined) {
    const override = `<Override PartName="${partName}" ContentType="${SHEET_FORMAT_METADATA_CONTENT_TYPE}"/>`
    pkg.write(contentTypesPath, contentTypes.replace('</Types>', `${override}</Types>`))
    touchedEntries.add(contentTypesPath)
  }
}

const DRAWING_RELATIONSHIP_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing'
const IMAGE_RELATIONSHIP_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'
const SPREADSHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing'
const DRAWING_MAIN_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const OFFICE_REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
export const MAX_IMAGE_XML_ENTRY_BYTES = 32 * 1024 * 1024
export const MAX_IMAGE_XML_TOTAL_BYTES = 64 * 1024 * 1024
const MAX_IMAGE_XML_TRAVERSAL_STEPS = 500_000

function xmlChildren(
  parent: NamespacedXmlElement,
  namespaceUri: string,
  localName: string,
): readonly NamespacedXmlElement[] {
  return parent.children.filter(
    (child) => child.namespaceUri === namespaceUri && child.localName === localName,
  )
}

function xmlDescendants(
  parent: NamespacedXmlElement,
  namespaceUri: string,
  localName: string,
): readonly NamespacedXmlElement[] {
  const result: NamespacedXmlElement[] = []
  const pending = [...parent.children]
  let steps = 0
  while (pending.length > 0) {
    if (++steps > MAX_IMAGE_XML_TRAVERSAL_STEPS) {
      throw new Error('image XML traversal step limit exceeded')
    }
    const child = pending.pop()!
    if (child.namespaceUri === namespaceUri && child.localName === localName) result.push(child)
    for (const nested of child.children) pending.push(nested)
  }
  return result
}

function singleXmlElement(
  elements: readonly NamespacedXmlElement[],
  description: string,
): NamespacedXmlElement {
  if (elements.length !== 1) throw new Error(`${description} must occur exactly once`)
  return elements[0]!
}

function xmlAttribute(
  element: NamespacedXmlElement,
  namespaceUri: string | undefined,
  localName: string,
): string | undefined {
  const matches = element.attributes.filter(
    (attribute) => attribute.namespaceUri === namespaceUri && attribute.localName === localName,
  )
  if (matches.length > 1) throw new Error(`XML attribute ${localName} is duplicated`)
  return matches[0]?.value
}

interface ImportedSheetImages {
  readonly images: readonly SheetImageState[]
  readonly resources: readonly SheetImageResource[]
}

interface ImageImportBudget {
  visualCount: number
  totalResourceBytes: number
  readonly resourcesByPath: Map<string, SheetImageResource>
  readonly resourcesById: Map<string, SheetImageResource>
  readonly imageIds: Set<string>
}

interface ImageXmlBudget {
  totalBytes: number
  readonly textByPath: Map<string, string>
}

async function readImageXml(
  reader: EntrySource,
  path: string,
  budget: ImageXmlBudget,
): Promise<string> {
  const cached = budget.textByPath.get(path)
  if (cached !== undefined) return cached
  const declaredSize = await reader.uncompressedSize?.(path)
  if (
    declaredSize === undefined ||
    !Number.isSafeInteger(declaredSize) ||
    declaredSize < 0 ||
    declaredSize > MAX_IMAGE_XML_ENTRY_BYTES
  ) {
    throw new Error(`${path} exceeds the image XML entry limit`)
  }
  if (budget.totalBytes + declaredSize > MAX_IMAGE_XML_TOTAL_BYTES) {
    throw new Error('workbook exceeds the cumulative XML total limit for images')
  }
  budget.totalBytes += declaredSize
  const xml = await reader.readText(path)
  const actualSize = Buffer.byteLength(xml, 'utf8')
  if (actualSize > MAX_IMAGE_XML_ENTRY_BYTES) {
    throw new Error(`${path} exceeds the image XML entry limit`)
  }
  if (actualSize > declaredSize) {
    if (budget.totalBytes + actualSize - declaredSize > MAX_IMAGE_XML_TOTAL_BYTES) {
      throw new Error('workbook exceeds the cumulative XML total limit for images')
    }
    budget.totalBytes += actualSize - declaredSize
  }
  budget.textByPath.set(path, xml)
  return xml
}

async function importSheetImages(
  reader: EntrySource,
  worksheetPath: string,
  worksheetXml: string,
  sheetId: string,
  contentTypes: ContentTypeRegistrations,
  budget: ImageImportBudget,
  xmlBudget: ImageXmlBudget,
): Promise<ImportedSheetImages> {
  const worksheetRoot = parseNamespacedXml(worksheetXml, worksheetPath)
  if (worksheetRoot.namespaceUri !== SPREADSHEET_NS || worksheetRoot.localName !== 'worksheet') {
    throw new Error(`${worksheetPath} is not a spreadsheet worksheet`)
  }
  const drawingLike = worksheetRoot.children.filter((child) => child.localName === 'drawing')
  if (drawingLike.some((child) => child.namespaceUri !== SPREADSHEET_NS)) {
    throw new Error(`${worksheetPath} has an unrecognized drawing namespace`)
  }
  const drawingIds = drawingLike.map((drawing) =>
    decodeXmlText(
      xmlAttribute(drawing, OFFICE_REL_NS, 'id') ??
        (() => {
          throw new Error(`${worksheetPath} drawing has no relationship id`)
        })(),
    ),
  )
  if (drawingIds.length === 0) return { images: [], resources: [] }
  if (drawingIds.length !== 1) throw new Error(`${worksheetPath} has multiple drawing elements`)
  const sheetRelsPath = relsPathFor(worksheetPath)
  // A dangling drawing marker is retained as opaque package state. Existing
  // safety preflights reject any mutation that would touch it; opening remains
  // compatible with workbooks that carry the marker without its rels part.
  if (!(await reader.has(sheetRelsPath))) return { images: [], resources: [] }
  const sheetRels = await readImageXml(reader, sheetRelsPath, xmlBudget)
  const drawingRelationships = parseRelationshipsStrict(sheetRels, sheetRelsPath).filter(
    (relationship) =>
      relationship.id === drawingIds[0] &&
      relationship.type === DRAWING_RELATIONSHIP_TYPE &&
      relationship.targetMode === undefined,
  )
  if (drawingRelationships.length !== 1) {
    throw new Error(`${worksheetPath} drawing relationship must be unique`)
  }
  const drawingPath = resolveRelTarget(worksheetPath, drawingRelationships[0]!.target)
  if (
    !/^xl\/drawings\/[A-Za-z0-9._-]+\.xml$/.test(drawingPath) ||
    !(await reader.has(drawingPath))
  ) {
    throw new Error(`${worksheetPath} drawing relationship target is unsafe or missing`)
  }
  const drawingXml = await readImageXml(reader, drawingPath, xmlBudget)
  const drawingRoot = parseNamespacedXml(drawingXml, drawingPath)
  if (drawingRoot.namespaceUri !== DRAWING_NS || drawingRoot.localName !== 'wsDr') {
    throw new Error(`${drawingPath} has an unrecognized drawing namespace`)
  }
  const drawingRelsPath = relsPathFor(drawingPath)
  const drawingRels = (await reader.has(drawingRelsPath))
    ? parseRelationshipsStrict(
        await readImageXml(reader, drawingRelsPath, xmlBudget),
        drawingRelsPath,
      )
    : []
  const anchorLike = drawingRoot.children.filter(
    (child) => child.localName === 'oneCellAnchor' || child.localName === 'twoCellAnchor',
  )
  if (anchorLike.some((anchor) => anchor.namespaceUri !== DRAWING_NS)) {
    throw new Error(`${drawingPath} has an unrecognized image anchor namespace`)
  }
  const anchors = anchorLike.filter((anchor) => anchor.namespaceUri === DRAWING_NS)
  const images: SheetImageState[] = []
  const resources = new Map<string, SheetImageResource>()
  for (const [drawingIndex, anchor] of anchors.entries()) {
    const pictures = xmlDescendants(anchor, DRAWING_NS, 'pic')
    if (pictures.length === 0) continue
    const picture = singleXmlElement(pictures, `${drawingPath} anchor picture`)
    budget.visualCount += 1
    if (budget.visualCount > MAX_SHEET_IMAGE_VISUALS) {
      throw new Error('workbook image visual limit exceeded')
    }
    const blip = singleXmlElement(
      xmlDescendants(picture, DRAWING_MAIN_NS, 'blip'),
      `${drawingPath} image blip`,
    )
    const relationshipId = xmlAttribute(blip, OFFICE_REL_NS, 'embed')
    if (relationshipId === undefined) throw new Error(`${drawingPath} image anchor has no embed id`)
    const relationships = drawingRels.filter(
      (relationship) =>
        relationship.id === relationshipId &&
        relationship.type === IMAGE_RELATIONSHIP_TYPE &&
        relationship.targetMode === undefined,
    )
    if (relationships.length !== 1) {
      throw new Error(`${drawingPath} image relationship must be unique`)
    }
    const mediaPath = resolveRelTarget(drawingPath, relationships[0]!.target)
    if (!/^xl\/media\/[A-Za-z0-9._-]+\.(?:png|jpe?g|gif)$/i.test(mediaPath)) {
      throw new Error(`${drawingPath} image relationship target is unsafe`)
    }
    if (!(await reader.has(mediaPath)) || reader.readBinary === undefined) {
      throw new Error(`${drawingPath} image media is missing or unreadable`)
    }
    const extension = mediaPath.slice(mediaPath.lastIndexOf('.') + 1).toLowerCase()
    const extensionMime: SheetImageMime =
      extension === 'png' ? 'image/png' : extension === 'gif' ? 'image/gif' : 'image/jpeg'
    const declared =
      contentTypes.overrides.get(`/${mediaPath}`) ?? contentTypes.defaults.get(extension)
    if (declared !== extensionMime) {
      throw new Error(`${mediaPath} extension and package content type do not match`)
    }
    let resource = budget.resourcesByPath.get(mediaPath)
    if (resource === undefined) {
      const declaredSize = await reader.uncompressedSize?.(mediaPath)
      if (
        declaredSize === undefined ||
        !Number.isSafeInteger(declaredSize) ||
        declaredSize < 1 ||
        declaredSize > MAX_SHEET_IMAGE_BYTES
      ) {
        throw new Error(`${mediaPath} exceeds the sheet image byte limit`)
      }
      const bytes = await reader.readBinary(mediaPath)
      if (bytes.byteLength !== declaredSize)
        throw new Error(`${mediaPath} changed while being read`)
      resource = decodeSheetImageBytes(bytes, extensionMime)
      const existingResource = budget.resourcesById.get(resource.id)
      if (existingResource === undefined) {
        if (budget.resourcesById.size >= MAX_SHEET_IMAGE_RESOURCES) {
          throw new Error('workbook image resource count limit exceeded')
        }
        if (budget.totalResourceBytes + resource.bytes.byteLength > MAX_SHEET_IMAGE_TOTAL_BYTES) {
          throw new Error('workbook image resource byte limit exceeded')
        }
        budget.resourcesById.set(resource.id, resource)
        budget.totalResourceBytes += resource.bytes.byteLength
      } else {
        resource = existingResource
      }
      budget.resourcesByPath.set(mediaPath, resource)
    }
    resources.set(resource.id, resource)
    const from = singleXmlElement(
      xmlChildren(anchor, DRAWING_NS, 'from'),
      `${drawingPath} image origin`,
    )
    const row = boundedAnchorElement(from, 'row', 1_048_575)
    const column = boundedAnchorElement(from, 'col', 16_383)
    const rowOffsetEmu = boundedAnchorOffsetElement(from, 'rowOff')
    const columnOffsetEmu = boundedAnchorOffsetElement(from, 'colOff')
    const extents = xmlChildren(anchor, DRAWING_NS, 'ext')
    if (extents.length > 1) throw new Error(`${drawingPath} image anchor has duplicate extents`)
    const extent = extents[0]
    const twoCellSize =
      extent === undefined ? twoCellAnchorPixelsElement(anchor, row, column) : undefined
    const width =
      extent === undefined
        ? twoCellSize?.width
        : emuToPixels(xmlAttribute(extent, undefined, 'cx') ?? '')
    const height =
      extent === undefined
        ? twoCellSize?.height
        : emuToPixels(xmlAttribute(extent, undefined, 'cy') ?? '')
    if (width === undefined || height === undefined) {
      throw new Error(`${drawingPath} image anchor has unsupported dimensions`)
    }
    const properties = xmlDescendants(picture, DRAWING_NS, 'cNvPr')
    const rawName =
      properties.length === 0
        ? undefined
        : xmlAttribute(
            singleXmlElement(properties, `${drawingPath} image properties`),
            undefined,
            'name',
          )
    const cataId =
      rawName === undefined
        ? undefined
        : /^Cata Image (image-[1-9][0-9]*)$/.exec(decodeXmlText(rawName))?.[1]
    const id =
      cataId ??
      `native-image:${createHash('sha256').update(`${sheetId}\0${drawingPath}\0${drawingIndex}`).digest('hex')}`
    if (budget.imageIds.has(id)) throw new Error(`workbook contains duplicate image id ${id}`)
    budget.imageIds.add(id)
    images.push({
      id,
      resourceId: resource.id,
      mimeType: resource.mimeType,
      anchor: { row, column, rowOffsetEmu, columnOffsetEmu },
      width,
      height,
      persistence: { relationshipId },
    })
  }
  return { images, resources: [...resources.values()] }
}

function boundedAnchorElement(
  parent: NamespacedXmlElement,
  element: 'row' | 'col',
  maximum: number,
): number {
  const child = singleXmlElement(
    xmlChildren(parent, DRAWING_NS, element),
    `drawing image ${element}`,
  )
  const raw = child.text
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) throw new Error(`drawing image ${element} is malformed`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value > maximum) {
    throw new Error(`drawing image ${element} is outside the OOXML grid`)
  }
  return value
}

function boundedAnchorOffsetElement(
  parent: NamespacedXmlElement,
  element: 'rowOff' | 'colOff',
): number {
  const child = singleXmlElement(
    xmlChildren(parent, DRAWING_NS, element),
    `drawing image ${element}`,
  )
  const raw = child.text
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) throw new Error(`drawing image ${element} is malformed`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new Error(`drawing image ${element} is malformed`)
  return value
}

function emuToPixels(raw: string): number | undefined {
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) return undefined
  const emu = Number(raw)
  if (!Number.isSafeInteger(emu) || emu < 1) return undefined
  const pixels = Math.max(1, Math.floor(emu / 9_525 + 0.5))
  return Number.isSafeInteger(pixels) && pixels <= 32_768 ? pixels : undefined
}

function twoCellAnchorPixelsElement(
  anchor: NamespacedXmlElement,
  fromRow: number,
  fromColumn: number,
): { width: number; height: number } | undefined {
  const to = xmlChildren(anchor, DRAWING_NS, 'to')
  if (to.length !== 1) return undefined
  const toRow = boundedAnchorElement(to[0]!, 'row', 1_048_575)
  const toColumn = boundedAnchorElement(to[0]!, 'col', 16_383)
  const fromRowOffset = boundedAnchorOffsetElement(
    singleXmlElement(xmlChildren(anchor, DRAWING_NS, 'from'), 'drawing image origin'),
    'rowOff',
  )
  const fromColumnOffset = boundedAnchorOffsetElement(
    singleXmlElement(xmlChildren(anchor, DRAWING_NS, 'from'), 'drawing image origin'),
    'colOff',
  )
  const toRowOffset = boundedAnchorOffsetElement(to[0]!, 'rowOff')
  const toColumnOffset = boundedAnchorOffsetElement(to[0]!, 'colOff')
  if (toRow < fromRow || toColumn < fromColumn) return undefined
  const width = Math.floor(
    (toColumn - fromColumn) * 64 + (toColumnOffset - fromColumnOffset) / 9_525 + 0.5,
  )
  const height = Math.floor((toRow - fromRow) * 20 + (toRowOffset - fromRowOffset) / 9_525 + 0.5)
  if (width < 1 || height < 1 || width > 32_768 || height > 32_768) return undefined
  return { width, height }
}

export async function readBasicWorkbook(buffer: Buffer): Promise<ImportedXlsx> {
  return readBasicWorkbookFromSource(await createBufferEntrySource(buffer))
}

export async function readBasicWorkbookFromSource(zip: EntrySource): Promise<ImportedXlsx> {
  const imageXmlBudget: ImageXmlBudget = { totalBytes: 0, textByPath: new Map() }
  const contentTypes = parseContentTypesStrict(
    await readImageXml(zip, '[Content_Types].xml', imageXmlBudget),
  )
  const imageImportBudget: ImageImportBudget = {
    visualCount: 0,
    totalResourceBytes: 0,
    resourcesByPath: new Map(),
    resourcesById: new Map(),
    imageIds: new Set(),
  }
  const workbookXml = await readImageXml(zip, 'xl/workbook.xml', imageXmlBudget)
  const sharedStrings = await readSharedStrings(zip)
  const stylesPath =
    (await resolveWorkbookRelatedPart(zip, STYLES_REL_TYPE)) ??
    ((await zip.has('xl/styles.xml')) ? 'xl/styles.xml' : undefined)
  const themePath =
    (await resolveWorkbookRelatedPart(zip, THEME_REL_TYPE)) ??
    ((await zip.has('xl/theme/theme1.xml')) ? 'xl/theme/theme1.xml' : undefined)
  const stylesXml = stylesPath === undefined ? undefined : await zip.readText(stylesPath)
  const themeXml = themePath === undefined ? undefined : await zip.readText(themePath)
  const formatMetadata = await readSheetFormatMetadata(zip)
  await validateSheetFormatHyperlinkMetadata(zip, workbookXml, formatMetadata)
  const identityByCell = new Map(
    (formatMetadata?.hyperlinks ?? []).map((identity) => [
      `${identity.sheetId}\0${identity.address}`,
      identity.id,
    ]),
  )
  const reservedIds = new Set(formatMetadata?.hyperlinks.map((identity) => identity.id) ?? [])
  const usedIds = new Set<string>()
  const conditionalFormatMetadata = new Map(
    (formatMetadata?.conditionalFormats ?? []).map((entry) => [entry.sheetId, entry.ids]),
  )
  const reservedConditionalFormatIds = new Set(
    (formatMetadata?.conditionalFormats ?? []).flatMap((entry) => entry.ids),
  )
  const usedConditionalFormatIds = new Set<string>()
  let nextConditionalFormatNumber =
    Math.max(
      0,
      ...(formatMetadata?.conditionalFormats ?? []).flatMap((entry) =>
        entry.ids.map((id) => Number(id.slice(3))),
      ),
    ) + 1
  const allocateConditionalFormatId = (): string => {
    while (
      reservedConditionalFormatIds.has(`cf-${nextConditionalFormatNumber}`) ||
      usedConditionalFormatIds.has(`cf-${nextConditionalFormatNumber}`)
    ) {
      nextConditionalFormatNumber += 1
    }
    const id = `cf-${nextConditionalFormatNumber++}`
    usedConditionalFormatIds.add(id)
    return id
  }
  let nextLinkNumber =
    Math.max(
      0,
      ...(formatMetadata?.hyperlinks.map((identity) => Number(identity.id.slice(5))) ?? []),
    ) + 1
  const allocateLinkId = (): string => {
    while (reservedIds.has(`link-${nextLinkNumber}`) || usedIds.has(`link-${nextLinkNumber}`)) {
      nextLinkNumber += 1
    }
    const id = `link-${nextLinkNumber}`
    nextLinkNumber += 1
    usedIds.add(id)
    return id
  }
  const sheets: WorksheetState[] = []
  const imageResources = new Map<string, SheetImageResource>()
  const sheetNamesById: Record<string, string> = {}
  const sheetIdsByName = new Map<string, string>()
  for (const sheetMatch of workbookXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const attributes = sheetMatch[1] ?? ''
    const name = readXmlAttribute(attributes, 'name')
    const sheetNumber = readXmlAttribute(attributes, 'sheetId')
    if (name !== undefined && sheetNumber !== undefined) {
      sheetIdsByName.set(decodeXmlText(name), `sheet-${parseOoxmlSheetId(sheetNumber)}`)
    }
  }
  const pivotIdentityBySheet = new Map(
    (formatMetadata?.pivotTables ?? []).map((entry) => [entry.sheetId, entry.pivots]),
  )
  const sheetPattern = /<sheet\b([^>]*)\/?>/g
  let match: RegExpExecArray | null
  while ((match = sheetPattern.exec(workbookXml)) !== null) {
    const attributes = match[1] ?? ''
    const name = readXmlAttribute(attributes, 'name')
    const sheetNumber = readXmlAttribute(attributes, 'sheetId')
    if (!name || !sheetNumber) continue
    const decodedName = decodeXmlText(name)
    const id = `sheet-${parseOoxmlSheetId(sheetNumber)}`
    const worksheetPath = await resolveWorksheetPath(zip, decodedName)
    const relsPath = worksheetPath.replace(/^(xl\/worksheets\/)([^/]+)$/, '$1_rels/$2.rels')
    const hyperlinkRels = (await zip.has(relsPath))
      ? await readImageXml(zip, relsPath, imageXmlBudget)
      : null
    const hasDrawingRelationship =
      hyperlinkRels !== null &&
      parseRelationshipsStrict(hyperlinkRels, relsPath).some(
        (relationship) =>
          relationship.type === DRAWING_RELATIONSHIP_TYPE && relationship.targetMode === undefined,
      )
    const worksheetXml = hasDrawingRelationship
      ? await readImageXml(zip, worksheetPath, imageXmlBudget)
      : await zip.readText(worksheetPath)
    const hyperlinks = Object.fromEntries(
      parseWorksheetHyperlinks(worksheetXml, hyperlinkRels).map((link) => {
        const metadataId = identityByCell.get(`${id}\0${link.address.toUpperCase()}`)
        const linkId =
          metadataId !== undefined && !usedIds.has(metadataId) ? metadataId : allocateLinkId()
        usedIds.add(linkId)
        return [
          link.address.toUpperCase(),
          {
            id: linkId,
            target: link.target,
            ...(link.display === undefined ? {} : { display: link.display }),
            ...(link.tooltip === undefined ? {} : { tooltip: link.tooltip }),
            ...(link.location === undefined ? {} : { location: link.location }),
          },
        ]
      }),
    )
    const hidden = parseSheetHidden(match[0])
    const formats =
      stylesXml === undefined ? {} : importResolvedSheetFormats(worksheetXml, stylesXml, themeXml)
    const filterMetadata = formatMetadata?.filters?.find((entry) => entry.sheetId === id)?.filter
    const autoFilter = parseAutoFilter(
      worksheetXml,
      id,
      filterMetadata === undefined ? undefined : (filterMetadata as FilterOwnershipMetadata),
    )
    const validationMetadata = formatMetadata?.dataValidations?.filter((validation) =>
      validation.target.mode === 'column'
        ? validation.target.sheetId === id
        : validation.target.ranges.some((range) => range.sheetId === id),
    )
    const dataValidations = parseDataValidations(
      worksheetXml,
      id,
      validationMetadata !== undefined && validationMetadata.length > 0
        ? validationMetadata
        : undefined,
    )
    const persistedConditionalFormatIds = conditionalFormatMetadata.get(id)
    let persistedConditionalFormatIndex = 0
    const conditionalFormats = parseConditionalFormats(worksheetXml, stylesXml, () => {
      const persisted = persistedConditionalFormatIds?.[persistedConditionalFormatIndex++]
      if (persisted === undefined) return allocateConditionalFormatId()
      usedConditionalFormatIds.add(persisted)
      return persisted
    })
    if (
      persistedConditionalFormatIds !== undefined &&
      persistedConditionalFormatIndex !== persistedConditionalFormatIds.length
    ) {
      throw new Error('sheet format conditional-format metadata does not match native rules')
    }
    conditionalFormatMetadata.delete(id)
    const freeze = parseFrozenPane(worksheetXml)
    const importedImages = await importSheetImages(
      zip,
      worksheetPath,
      worksheetXml,
      id,
      contentTypes,
      imageImportBudget,
      imageXmlBudget,
    )
    const importedCharts = await importSheetCharts(zip, worksheetPath, id)
    const importedPivots = await importWorksheetPivots(
      zip,
      worksheetPath,
      worksheetXml,
      sheetIdsByName,
      pivotIdentityBySheet.get(id) ?? [],
    )
    pivotIdentityBySheet.delete(id)
    for (const resource of importedImages.resources) imageResources.set(resource.id, resource)
    sheets.push({
      id,
      name: decodedName,
      cells: parseWorksheetCells(worksheetXml, sharedStrings),
      ...(hidden === true ? { hidden } : {}),
      ...parseWorksheetDimensions(worksheetXml),
      ...formats,
      ...(Object.keys(hyperlinks).length === 0 ? {} : { hyperlinks }),
      ...(autoFilter === undefined ? {} : { autoFilter }),
      ...(conditionalFormats.rules.length === 0
        ? {}
        : { conditionalFormats: conditionalFormats.rules }),
      ...(conditionalFormats.opaque ? { conditionalFormatPersistence: { opaque: true } } : {}),
      ...(dataValidations.length === 0 ? {} : { dataValidations }),
      ...(freeze === undefined ? {} : { freeze }),
      ...(importedImages.images.length === 0 ? {} : { images: importedImages.images }),
      ...(importedCharts.length === 0 ? {} : { visuals: importedCharts }),
      ...(importedPivots.length === 0 ? {} : { pivotTables: importedPivots }),
    })
    sheetNamesById[id] = decodedName
  }
  if (sheets.length === 0) throw new Error('Workbook contains no readable worksheets.')
  for (const entry of formatMetadata?.filters ?? []) {
    if (sheetNamesById[entry.sheetId] === undefined) {
      throw new Error('sheet format filter metadata references an unknown sheet')
    }
  }
  for (const validation of formatMetadata?.dataValidations ?? []) {
    const targetIds =
      validation.target.mode === 'column'
        ? [validation.target.sheetId]
        : validation.target.ranges.map((range) => range.sheetId)
    if (targetIds.some((sheetId) => sheetNamesById[sheetId] === undefined)) {
      throw new Error('sheet format validation metadata references an unknown sheet')
    }
  }
  if (conditionalFormatMetadata.size > 0) {
    throw new Error('sheet format conditional-format metadata references an unknown sheet')
  }
  if (pivotIdentityBySheet.size > 0) {
    throw new Error('sheet pivot identity metadata references an unknown sheet')
  }
  return {
    snapshot: {
      revision: 0,
      sheets,
      ...(imageResources.size === 0
        ? {}
        : {
            imageResources: Object.fromEntries(
              [...imageResources.values()].map((resource) => [
                resource.id,
                {
                  id: resource.id,
                  mimeType: resource.mimeType,
                  byteLength: resource.bytes.byteLength,
                },
              ]),
            ),
          }),
    },
    sheetNamesById,
    ...(stylesXml === undefined
      ? {}
      : {
          defaultCellStyle: importDefaultCellFormat(stylesXml, themeXml),
          defaultCellFormatSafety: importDefaultCellFormatSafety(stylesXml, themeXml),
        }),
    ...(imageResources.size === 0 ? {} : { imageResources: [...imageResources.values()] }),
  }
}

export async function inventoryXlsx(buffer: Buffer): Promise<readonly PackageEntry[]> {
  const zip = await loadSafeZip(buffer)
  const entries: PackageEntry[] = []
  let totalSize = 0
  for (const [path, file] of Object.entries(zip.files)) {
    if (file.dir) continue
    const bytes = await file.async('nodebuffer')
    totalSize += bytes.length
    if (totalSize > MAX_UNCOMPRESSED_BYTES) {
      throw new Error('Workbook exceeds the uncompressed size limit.')
    }
    entries.push({ path, size: bytes.length, sha256: sha256(bytes) })
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path))
}

export async function applyPlanToXlsx(
  source: Buffer,
  plan: ChangePlan,
  sheetNamesById: Readonly<Record<string, string>>,
): Promise<XlsxMutation> {
  const pkg = new PackageEditor(await createBufferEntrySource(source))
  const touchedEntries = new Set<string>()
  const sharedStrings = await readSharedStrings(pkg)

  for (const change of plan.cellChanges) {
    const sheetName = sheetNamesById[change.sheetId]
    if (!sheetName) throw new Error(`Missing XLSX sheet mapping for ${change.sheetId}.`)
    const worksheetPath = await resolveWorksheetPath(pkg, sheetName)
    const worksheetXml = await pkg.readText(worksheetPath)
    const actualCell = parseCell(worksheetXml, change.address, sharedStrings)
    if (!cellsEqual(actualCell, change.before)) {
      throw new Error(`${sheetName}!${change.address} no longer has the expected content.`)
    }
    pkg.write(worksheetPath, patchCellKeepingStyle(worksheetXml, change.address, change.after))
    touchedEntries.add(worksheetPath)
  }

  for (const rename of plan.sheetRenames) {
    const workbookPath = 'xl/workbook.xml'
    const workbookXml = await pkg.readText(workbookPath)
    const currentName = sheetNamesById[rename.sheetId]
    if (!currentName) throw new Error(`Missing XLSX sheet mapping for ${rename.sheetId}.`)
    if (currentName !== rename.before)
      throw new Error(`Sheet ${rename.sheetId} no longer has the expected name.`)
    pkg.write(workbookPath, replaceSheetName(workbookXml, currentName, rename.after))
    touchedEntries.add(workbookPath)
  }

  return assembleWithJsZip(source, pkg.toPlan(touchedEntries))
}

/// Save path for user edits on streamed workbooks. Unlike applyPlanToXlsx
/// there is no per-cell before-check: the caller gates on the whole-file
/// SHA-256 recorded at open time, which the streamed originals came from.
export async function applyCellEditsToXlsx(
  source: Buffer,
  edits: readonly CellEdit[],
  structuralOps: readonly SheetStructuralOps[] = [],
  chartEdits: readonly WorkbookChartEdit[] = [],
  sheetPlan?: SheetEditPlan,
  filterStates: readonly SheetFilterState[] = [],
  hyperlinkEdits: readonly SheetHyperlinkEdits[] = [],
  cfStates: readonly SheetCfState[] = [],
  dvStates: readonly SheetDvState[] = [],
  sheetProtections: readonly SheetProtectionState[] = [],
  definedNamesState: DefinedNamesState | null = null,
  pageSetupStates: readonly SheetPageSetupState[] = [],
  noteStates: readonly SheetNoteState[] = [],
  formulaValues: readonly SheetFormulaValues[] = [],
  formatMetadataState?: SheetFormatMetadataState,
  visualAdditions: readonly SheetVisualAddition[] = [],
  visualEdits: readonly WorkbookVisualEdit[] = [],
  chartReplacements: readonly SheetChartReplacement[] = [],
  pivotAdditions: readonly SheetPivotAddition[] = [],
  pivotCacheRefreshPaths: readonly string[] = [],
  pivotRefreshUpdates: readonly PivotRefreshUpdate[] = [],
  pivotRemovals: readonly SheetPivotRemoval[] = [],
): Promise<XlsxMutation> {
  const plan = await planCellEditsToXlsx(
    await createBufferEntrySource(source),
    edits,
    structuralOps,
    chartEdits,
    sheetPlan,
    filterStates,
    hyperlinkEdits,
    cfStates,
    dvStates,
    sheetProtections,
    definedNamesState,
    visualAdditions,
    pageSetupStates,
    noteStates,
    [],
    pivotAdditions,
    pivotCacheRefreshPaths,
    pivotRefreshUpdates,
    visualEdits,
    [],
    formulaValues,
    formatMetadataState,
    chartReplacements,
    pivotRemovals,
  )
  return assembleWithJsZip(source, plan)
}

export interface SheetNoteState {
  readonly sheetName: string
  readonly notes: readonly SheetNote[]
}

export interface SheetVisualAddition {
  readonly sheetName: string
  readonly anchor: DrawingAnchor
  readonly chart?: ChartAdd | undefined
  readonly shape?: ShapeAdd | undefined
  readonly image?: ImageAdd | undefined
}

export interface SheetChartReplacement {
  readonly chartPath: string
  readonly xml: string
}

export interface SheetTableAddition {
  readonly sheetName: string
  readonly area: TableArea
  readonly name: string
  readonly columnNames: readonly string[]
  readonly style?: string | undefined
  readonly bandedRows: boolean
}

export interface SheetPivotAddition {
  /// Sheet that receives the pivot output.
  readonly sheetName: string
  readonly sourceSheetName: string
  readonly sourceArea: TableArea
  readonly location: TableArea
  readonly name: string
  readonly fieldNames: readonly string[]
  /// Indices into fieldNames for the row dimension levels (outer → inner).
  readonly rowFieldIndices: readonly number[]
  readonly columnFieldIndex?: number | undefined
  /// Indices into fieldNames for report-filter (page) fields.
  readonly pageFieldIndices?: readonly number[] | undefined
  /// Deduplicated members of the level-0 row field; with multiple levels this
  /// equals rowLevelItems[0].
  readonly rowItems: readonly string[]
  /// Deduplicated member lists per row level (required for multi-level rows, see
  /// PivotAddition).
  readonly rowLevelItems?: readonly (readonly string[])[] | undefined
  /// Row-by-row layout of the output data rows (required for multi-level rows,
  /// see PivotAddition).
  readonly rowLines?: readonly PivotAddRowLine[] | undefined
  readonly columnItems?: readonly string[] | undefined
  /// Multi-level columns: column dimension field indices (outer first; takes
  /// precedence over columnFieldIndex when provided).
  readonly columnFieldIndices?: readonly number[] | undefined
  /// Deduplicated member lists per column level (required with ≥2 column levels,
  /// see PivotAddition).
  readonly colLevelItems?: readonly (readonly string[])[] | undefined
  /// Column-by-column layout of the output data columns (excluding the trailing
  /// grand-total column; required with ≥2 column levels).
  readonly colLines?: readonly PivotAddRowLine[] | undefined
  /// Grouping rules for dimension fields (date/numeric ranges), see PivotAddition.
  readonly groupings?: readonly PivotAddGrouping[] | undefined
  /// Value/label filters plus the filtered-out hidden members, see PivotAddition.
  readonly filters?: readonly PivotFilterDef[] | undefined
  readonly rowHiddenItems?: readonly (readonly number[])[] | undefined
  readonly colHiddenItems?: readonly (readonly number[])[] | undefined
  readonly values: readonly PivotValueSpec[]
}

export interface SheetPivotRemoval {
  readonly sheetName: string
  readonly pivotTablePath: string
  readonly cacheDefinitionPath: string
}

export type { PivotRefreshUpdate } from './xlsx-pivot-expand'
export { PivotExpandError } from './xlsx-pivot-expand'
export type { SheetSparklineAddition } from './xlsx-sparkline'

/// Assembler-independent planning: computes the patched entry contents for a
/// set of edits without materializing the output archive.
export async function planCellEditsToXlsx(
  source: EntrySource,
  edits: readonly CellEdit[],
  structuralOps: readonly SheetStructuralOps[] = [],
  chartEdits: readonly WorkbookChartEdit[] = [],
  sheetPlan?: SheetEditPlan,
  filterStates: readonly SheetFilterState[] = [],
  hyperlinkEdits: readonly SheetHyperlinkEdits[] = [],
  cfStates: readonly SheetCfState[] = [],
  dvStates: readonly SheetDvState[] = [],
  sheetProtections: readonly SheetProtectionState[] = [],
  definedNamesState: DefinedNamesState | null = null,
  visualAdditions: readonly SheetVisualAddition[] = [],
  pageSetupStates: readonly SheetPageSetupState[] = [],
  noteStates: readonly SheetNoteState[] = [],
  tableAdditions: readonly SheetTableAddition[] = [],
  pivotAdditions: readonly SheetPivotAddition[] = [],
  pivotCacheRefreshPaths: readonly string[] = [],
  pivotRefreshUpdates: readonly PivotRefreshUpdate[] = [],
  visualEdits: readonly WorkbookVisualEdit[] = [],
  sparklineAdditions: readonly SheetSparklineAddition[] = [],
  formulaValues: readonly SheetFormulaValues[] = [],
  formatMetadataState?: SheetFormatMetadataState,
  chartReplacements: readonly SheetChartReplacement[] = [],
  pivotRemovals: readonly SheetPivotRemoval[] = [],
): Promise<MutationPlan> {
  if (
    edits.length === 0 &&
    structuralOps.length === 0 &&
    chartEdits.length === 0 &&
    sheetPlan === undefined &&
    filterStates.length === 0 &&
    hyperlinkEdits.length === 0 &&
    cfStates.length === 0 &&
    dvStates.length === 0 &&
    sheetProtections.length === 0 &&
    definedNamesState === null &&
    visualAdditions.length === 0 &&
    pageSetupStates.length === 0 &&
    noteStates.length === 0 &&
    tableAdditions.length === 0 &&
    pivotAdditions.length === 0 &&
    pivotCacheRefreshPaths.length === 0 &&
    pivotRefreshUpdates.length === 0 &&
    visualEdits.length === 0 &&
    sparklineAdditions.length === 0 &&
    formulaValues.every((sheet) => sheet.cells.length === 0) &&
    formatMetadataState === undefined &&
    chartReplacements.length === 0 &&
    pivotRemovals.length === 0
  ) {
    throw new Error('There are no edits to save.')
  }
  // A pending pivot pins final coordinates for its source and output; shifts
  // on either sheet, and sheet renames (worksheetSource@sheet), would desync
  // the recorded ranges. Fail closed, mirroring the table-add guard.
  if (pivotAdditions.length > 0) {
    if (sheetPlan !== undefined) {
      throw new Error(
        'A new pivot cannot be saved together with sheet management changes — ' +
          'save the pivot first.',
      )
    }
    const pivotSheets = new Set(
      pivotAdditions.flatMap((pivot) => [pivot.sheetName, pivot.sourceSheetName]),
    )
    if (structuralOps.some((sheet) => sheet.ops.length > 0 && pivotSheets.has(sheet.sheetName))) {
      throw new Error(
        'A new pivot cannot be saved together with row/column changes on its ' +
          'sheets — save the pivot first.',
      )
    }
  }
  // A pending table add pins final coordinates; row/column shifts on the same
  // sheet would desync the recorded range. The renderer saves before allowing
  // further structural work, so this is a defensive fail-closed check.
  if (tableAdditions.length > 0) {
    const tableSheets = new Set(tableAdditions.map((table) => table.sheetName))
    if (structuralOps.some((sheet) => sheet.ops.length > 0 && tableSheets.has(sheet.sheetName))) {
      throw new Error(
        'A new table cannot be saved together with row/column changes on its ' +
          'sheet — save the table first.',
      )
    }
  }
  // The defined-names snapshot carries model coordinates and file sheet
  // indices; replaying structural or sheet operations underneath it would
  // desync both. The renderer blocks the combination too.
  if (
    definedNamesState !== null &&
    (structuralOps.some((sheet) => sheet.ops.length > 0) || sheetPlan !== undefined)
  ) {
    throw new DefinedNameError(
      'Defined-name edits cannot be saved together with row/column or sheet ' +
        'changes — save one of them first.',
    )
  }
  const pkg = new PackageEditor(source)
  const touchedEntries = new Set<string>()

  // Added sheets get their parts up front so cell edits, structural ops, and
  // the cross-sheet scan below all see them. Duplicates are seeded from the
  // source sheet's part; their journaled edits replay on top like any other.
  const additions =
    sheetPlan === undefined
      ? []
      : await allocateAddedSheets(
          pkg,
          sheetPlan.additions.map((addition) => addition.name),
        )
  const additionPaths = new Map(additions.map((addition) => [addition.name, addition.path]))
  for (const [index, addition] of additions.entries()) {
    const plannedAddition = sheetPlan?.additions[index]
    const sourceSheetName = plannedAddition?.sourceSheetName
    if (sourceSheetName === undefined) {
      pkg.add(addition.path, buildWorksheetPartXml())
      continue
    }
    const sourcePath = await resolveWorksheetPath(pkg, sourceSheetName)
    if (!(await pkg.canPatch(sourcePath))) {
      throw new SheetEditError(
        `${sourcePath} is too large to load — duplicating "${sourceSheetName}" ` +
          'cannot be saved.',
      )
    }
    assertNoSheetScopedDefinedNames(await pkg.readText('xl/workbook.xml'), sourceSheetName)
    let cloneXml = sanitizeClonedWorksheetXml(await pkg.readText(sourcePath))
    const sourceRelsPath = relsPathFor(sourcePath)
    if (await pkg.has(sourceRelsPath)) {
      let sourceRelsXml = await pkg.readText(sourceRelsPath)
      if (plannedAddition?.rebuildDrawings === true) {
        const graph = await inspectRemovableSheetChartGraph(pkg, sourcePath, sourceSheetName)
        // A source with no physical drawing only has session-added visuals.
        // The final visual-addition pass builds independent graphs for both sheets.
        if (graph.chartPaths.length > 0) {
          const relationships = parseRelationshipsStrict(sourceRelsXml, sourceRelsPath)
          for (const relationship of relationships.filter((entry) =>
            entry.type.endsWith('/drawing'),
          )) {
            sourceRelsXml = removeRelationshipById(sourceRelsXml, relationship.id)
            cloneXml = removeWorksheetDrawingByRelationshipId(cloneXml, relationship.id)
          }
        }
      }
      const rels = prepareClonedSheetRels(sourceRelsXml, sourceSheetName)
      if (rels.droppedPrinterSettings) cloneXml = stripPageSetupRelIds(cloneXml)
      if (rels.relsXml !== null) {
        pkg.add(
          addition.path.replace(/^(xl\/worksheets\/)([^/]+)$/, '$1_rels/$2.rels'),
          rels.relsXml,
        )
      }
    }
    pkg.add(addition.path, cloneXml)
  }

  const sheetNames = new Set([
    ...edits.map((edit) => edit.sheetName),
    ...structuralOps.map((sheet) => sheet.sheetName),
    ...filterStates.map((state) => state.sheetName),
    ...hyperlinkEdits.map((sheet) => sheet.sheetName),
    ...cfStates.map((state) => state.sheetName),
    ...dvStates.map((state) => state.sheetName),
    ...sheetProtections.map((state) => state.sheetName),
    ...pageSetupStates.map((state) => state.sheetName),
    ...formulaValues.filter((sheet) => sheet.cells.length > 0).map((sheet) => sheet.sheetName),
  ])
  const worksheetXmls = new Map<string, string>()
  const worksheetPaths = new Map<string, string>()
  for (const sheetName of sheetNames) {
    const worksheetPath =
      additionPaths.get(sheetName) ?? (await resolveWorksheetPath(pkg, sheetName))
    worksheetPaths.set(sheetName, worksheetPath)
    worksheetXmls.set(sheetName, await pkg.readText(worksheetPath))
  }

  // Pivot layout expansion: conflict-check and update pivotTableDefinition
  // location refs before any cell edits are applied, so the worksheetXml
  // seen by worksheetHasContentInArea reflects the pre-edit state.
  if (pivotRefreshUpdates.length > 0) {
    // The renderer only carries the sheet name; resolve it to a part path here
    // before expanding.
    const resolvedUpdates: PivotRefreshUpdate[] = []
    for (const update of pivotRefreshUpdates) {
      const worksheetPath =
        update.worksheetPath ??
        (update.sheetName !== undefined
          ? await resolveWorksheetPath(pkg, update.sheetName)
          : undefined)
      if (worksheetPath === undefined) {
        throw new Error('A pivot refresh update needs a worksheetPath or sheetName.')
      }
      resolvedUpdates.push({ ...update, worksheetPath })
    }
    await applyPivotLayoutExpansions(pkg, resolvedUpdates, touchedEntries)
  }

  // Structural operations replay first: journaled cell edits are already in
  // the post-operation coordinate space. Qualified references from other
  // sheets, defined names, and chart series shift along with the edited sheet.
  const workbookPath = 'xl/workbook.xml'
  const originalWorkbookXml = await pkg.readText(workbookPath)
  let workbookXml = originalWorkbookXml
  for (const { sheetName, ops } of structuralOps) {
    if (ops.length === 0) continue
    worksheetXmls.set(
      sheetName,
      applyStructuralOps(worksheetXmls.get(sheetName) ?? '', ops, sheetName),
    )
    const editedPath = worksheetPaths.get(sheetName)
    if (editedPath !== undefined) {
      await shiftAnchoredSheetParts(
        pkg,
        editedPath,
        worksheetXmls.get(sheetName) ?? '',
        ops,
        touchedEntries,
      )
    }
    const nameByPath = new Map([...worksheetPaths].map(([name, path]) => [path, name]))
    for (const path of await pkg.paths()) {
      const isOtherSheet =
        path.startsWith('xl/worksheets/') && path.endsWith('.xml') && path !== editedPath
      const isChart = path.startsWith('xl/charts/') && path.endsWith('.xml')
      if (!isOtherSheet && !isChart) continue
      // A sheet with its own pending edits lives in worksheetXmls — shift that
      // copy, or the final write-back would overwrite this pass.
      const trackedName = nameByPath.get(path)
      if (trackedName === undefined && !(await pkg.canPatch(path))) {
        // Too large to rewrite: safe to leave alone unless it references the
        // shifted sheet — an unshifted qualified reference would corrupt it.
        if (await pkg.containsText(path, sheetName)) {
          throw new Error(
            `${path} references "${sheetName}" but is too large to rewrite — ` +
              'this structural change cannot be saved.',
          )
        }
        continue
      }
      const xml =
        trackedName !== undefined
          ? (worksheetXmls.get(trackedName) ?? '')
          : await pkg.readText(path)
      const shifted = isChart
        ? shiftChartReferences(xml, sheetName, ops)
        : shiftCrossSheetFormulas(xml, sheetName, ops)
      if (shifted === xml) continue
      if (trackedName !== undefined) {
        worksheetXmls.set(trackedName, shifted)
      } else {
        pkg.write(path, shifted)
        touchedEntries.add(path)
      }
    }
    const shiftedWorkbook = shiftDefinedNames(workbookXml, sheetName, ops)
    if (shiftedWorkbook !== workbookXml) {
      workbookXml = shiftedWorkbook
      pkg.write(workbookPath, workbookXml)
      touchedEntries.add(workbookPath)
    }
  }

  const editsBySheet = new Map<string, CellEdit[]>()
  for (const edit of edits) {
    const sheetEdits = editsBySheet.get(edit.sheetName) ?? []
    sheetEdits.push(edit)
    editsBySheet.set(edit.sheetName, sheetEdits)
  }
  let stylesheet: StylesheetEditor | null = null
  let stylesPath = await resolveWorkbookRelatedPart(pkg, STYLES_REL_TYPE)
  if (edits.some((edit) => edit.style !== undefined) || cfStates.length > 0) {
    if (stylesPath === undefined) {
      await addDefaultStylesheet(pkg, touchedEntries)
      stylesPath = 'xl/styles.xml'
    }
    stylesheet = new StylesheetEditor(await pkg.readText(stylesPath))
  }
  for (const [sheetName, sheetEdits] of editsBySheet) {
    let worksheetXml = worksheetXmls.get(sheetName) ?? ''
    for (const edit of sheetEdits) {
      const address = toA1Address(edit.row, edit.column)
      let styleOverride: number | undefined
      if (edit.styleReset) {
        styleOverride = edit.style && stylesheet ? stylesheet.resolveStyle(0, edit.style) : 0
      } else if (edit.style && stylesheet) {
        const baseIndex = readEffectiveCellStyleIndex(worksheetXml, address) ?? 0
        styleOverride = stylesheet.resolveStyle(baseIndex, edit.style)
      }
      if (edit.writeValue) {
        worksheetXml = patchCellKeepingStyle(
          worksheetXml,
          address,
          edit.cell,
          styleOverride,
          edit.rich,
        )
        if (edit.removeIfEmpty) worksheetXml = removeEmptyCell(worksheetXml, address)
      } else {
        worksheetXml = patchCellStyleOnly(worksheetXml, address, styleOverride, edit.removeIfEmpty)
      }
    }
    worksheetXmls.set(sheetName, expandWorksheetDimensionToCells(worksheetXml))
  }
  // Recalculated formula results: refresh each formula cell's cached
  // <v> while leaving its <f> alone. Applied after the value edits so a cell the
  // user turned into a literal keeps that literal.
  for (const sheet of formulaValues) {
    if (sheet.cells.length === 0) continue
    let worksheetXml = worksheetXmls.get(sheet.sheetName)
    if (worksheetXml === undefined) continue
    for (const cell of sheet.cells) {
      worksheetXml = patchFormulaCachedValue(
        worksheetXml,
        toA1Address(cell.row, cell.column),
        cell.value,
      )
    }
    worksheetXmls.set(sheet.sheetName, worksheetXml)
  }
  // Hyperlink edits carry final coordinates, so they apply after the
  // structural replay; the rels sibling is created or rewritten alongside.
  for (const sheet of hyperlinkEdits) {
    if (sheet.edits.length === 0) continue
    const worksheetPath = worksheetPaths.get(sheet.sheetName)
    const worksheetXml = worksheetXmls.get(sheet.sheetName)
    if (!worksheetPath || worksheetXml === undefined) continue
    const relsPath = worksheetPath.replace(/^(xl\/worksheets\/)([^/]+)$/, '$1_rels/$2.rels')
    const relsExisted = await pkg.has(relsPath)
    const relsXml = relsExisted ? await pkg.readText(relsPath) : null
    const patch = applyHyperlinkEdits(worksheetXml, relsXml, sheet.edits)
    worksheetXmls.set(sheet.sheetName, ensureRelationshipNamespace(patch.worksheetXml))
    if (patch.relsChanged && patch.relsXml !== null) {
      if (relsExisted) {
        pkg.write(relsPath, patch.relsXml)
      } else {
        pkg.add(relsPath, patch.relsXml)
      }
      touchedEntries.add(relsPath)
    }
  }

  // Conditional formatting is declarative like filters: every section on a
  // dirty sheet is rewritten from the snapshot (final coordinates).
  for (const state of cfStates) {
    const worksheetXml = worksheetXmls.get(state.sheetName)
    if (worksheetXml === undefined || stylesheet === null) continue
    worksheetXmls.set(state.sheetName, applyCfRules(worksheetXml, state.rules, stylesheet))
  }

  // Data validation follows the same declarative rewrite.
  for (const state of dvStates) {
    const worksheetXml = worksheetXmls.get(state.sheetName)
    if (worksheetXml === undefined) continue
    worksheetXmls.set(state.sheetName, applyDvRules(worksheetXml, state.rules))
  }

  for (const state of sheetProtections) {
    const worksheetXml = worksheetXmls.get(state.sheetName)
    if (worksheetXml === undefined) continue
    worksheetXmls.set(state.sheetName, applySheetProtection(worksheetXml, state.protected))
  }

  // Page Layout settings merge attribute-by-attribute; untouched print
  // settings in the file stay verbatim.
  for (const state of pageSetupStates) {
    const worksheetXml = worksheetXmls.get(state.sheetName)
    if (worksheetXml === undefined) continue
    worksheetXmls.set(state.sheetName, applyPageSetupState(worksheetXml, state))
  }

  // Filter snapshots run after structural replay and cell edits, so their
  // coordinates and row set match the sheet's final content.
  for (const state of filterStates) {
    const worksheetXml = worksheetXmls.get(state.sheetName)
    if (worksheetXml === undefined) continue
    worksheetXmls.set(state.sheetName, applyFilterState(worksheetXml, state))
  }

  for (const [sheetName, worksheetXml] of worksheetXmls) {
    const worksheetPath = worksheetPaths.get(sheetName)
    if (!worksheetPath) continue
    if (additionPaths.has(sheetName)) {
      pkg.add(worksheetPath, worksheetXml)
    } else {
      pkg.write(worksheetPath, worksheetXml)
    }
    touchedEntries.add(worksheetPath)
  }
  if (stylesheet?.changed && stylesPath !== undefined) {
    pkg.write(stylesPath, stylesheet.serialize())
    touchedEntries.add(stylesPath)
  }

  // Chart edits run after structural shifts so they patch the already-shifted
  // chart XML.
  for (const chartEdit of chartEdits) {
    const chartXml = await pkg.readText(chartEdit.chartPath)
    pkg.write(chartEdit.chartPath, applyChartEdit(chartXml, chartEdit))
    touchedEntries.add(chartEdit.chartPath)
  }

  const replacedChartPaths = new Set<string>()
  for (const replacement of chartReplacements) {
    if (
      !/^xl\/charts\/[A-Za-z0-9._-]+\.xml$/.test(replacement.chartPath) ||
      replacedChartPaths.has(replacement.chartPath) ||
      !(await pkg.has(replacement.chartPath))
    ) {
      throw new Error('Chart replacement has an unsafe, duplicate, or missing target part.')
    }
    const root = parseNamespacedXml(replacement.xml, replacement.chartPath)
    if (
      root.namespaceUri !== 'http://schemas.openxmlformats.org/drawingml/2006/chart' ||
      root.localName !== 'chartSpace'
    ) {
      throw new Error('Chart replacement is not a ChartML chartSpace part.')
    }
    replacedChartPaths.add(replacement.chartPath)
    pkg.write(replacement.chartPath, replacement.xml)
    touchedEntries.add(replacement.chartPath)
  }

  // Edits to file visuals run before any new anchors are appended, so the
  // sidecar's drawingIndex still matches the file's document order.
  if (visualEdits.length > 0) {
    await applyVisualEdits(pkg, visualEdits, touchedEntries)
  }

  // New visuals run after the worksheet XML flush above so the drawing
  // element lands on the final sheet content.
  if (visualAdditions.length > 0) {
    const resolved = []
    for (const addition of visualAdditions) {
      resolved.push({
        worksheetPath:
          additionPaths.get(addition.sheetName) ??
          (await resolveWorksheetPath(pkg, addition.sheetName)),
        anchor: addition.anchor,
        chart: addition.chart,
        shape: addition.shape,
        image: addition.image,
      })
    }
    await applyVisualAdditions(pkg, resolved, touchedEntries)
  }

  // Note snapshots replace each dirty sheet's whole comment set; they run
  // after the worksheet flush so the legacyDrawing element lands on the
  // final sheet XML.
  for (const state of noteStates) {
    const worksheetPath =
      additionPaths.get(state.sheetName) ?? (await resolveWorksheetPath(pkg, state.sheetName))
    await applySheetNotes(pkg, worksheetPath, state.notes, touchedEntries)
  }

  // Recomputed pivots: their output cells were saved as ordinary edits above;
  // flag the caches so Excel rebuilds them from the same source on open.
  for (const cachePath of pivotCacheRefreshPaths) {
    const cacheXml = await pkg.readText(cachePath)
    pkg.write(cachePath, setPivotRefreshOnLoad(cacheXml))
    touchedEntries.add(cachePath)
  }

  // New tables also run on the flushed worksheet XML: the <tableParts>
  // element and overlap checks see the final sheet content.
  if (tableAdditions.length > 0) {
    const resolvedTables = []
    for (const addition of tableAdditions) {
      resolvedTables.push({
        worksheetPath:
          additionPaths.get(addition.sheetName) ??
          (await resolveWorksheetPath(pkg, addition.sheetName)),
        area: addition.area,
        name: addition.name,
        columnNames: addition.columnNames,
        style: addition.style,
        bandedRows: addition.bandedRows,
      })
    }
    await applyTableAdditions(pkg, resolvedTables, touchedEntries)
  }

  // New sparklines also run on the flushed worksheet XML (extLst is the
  // worksheet's last element, after tableParts).
  if (sparklineAdditions.length > 0) {
    const groupsBySheet = new Map<string, SparklineGroupAdd[]>()
    for (const { sheetName, ...group } of sparklineAdditions) {
      const groups = groupsBySheet.get(sheetName) ?? []
      groups.push(group)
      groupsBySheet.set(sheetName, groups)
    }
    for (const [sheetName, groups] of groupsBySheet) {
      const worksheetPath =
        additionPaths.get(sheetName) ?? (await resolveWorksheetPath(pkg, sheetName))
      pkg.write(worksheetPath, applySparklineAdditions(await pkg.readText(worksheetPath), groups))
      touchedEntries.add(worksheetPath)
    }
  }

  // Any worksheet edit can invalidate the calculation chain — not just
  // structural shifts: overwriting a formula cell with a literal leaves a
  // calcChain entry pointing at a cell with no <f>, which Excel repairs with
  // a scary prompt. calcChain is a pure recalculation-order cache, so
  // drop it (with its content-type and relationship) whenever this save wrote
  // any worksheet part and let Excel rebuild it on open. Sheet set changes
  // are kept as an extra trigger (a removal-only save may touch no part).
  const sheetSetChanged =
    sheetPlan !== undefined &&
    (sheetPlan.additions.length > 0 ||
      sheetPlan.removals.length > 0 ||
      sheetPlan.orderChanged === true)
  const worksheetTouched = [...touchedEntries].some((path) => path.startsWith('xl/worksheets/'))
  if ((worksheetTouched || sheetSetChanged) && (await pkg.has('xl/calcChain.xml'))) {
    pkg.remove('xl/calcChain.xml')
    const contentTypesPath = '[Content_Types].xml'
    const contentTypes = await pkg.readText(contentTypesPath)
    const strippedTypes = contentTypes.replace(
      /<Override\b[^>]*PartName="\/xl\/calcChain\.xml"[^>]*\/>/,
      '',
    )
    if (strippedTypes !== contentTypes) {
      pkg.write(contentTypesPath, strippedTypes)
      touchedEntries.add(contentTypesPath)
    }
    const workbookRelsPath = 'xl/_rels/workbook.xml.rels'
    const workbookRels = await pkg.readText(workbookRelsPath)
    const strippedRels = workbookRels.replace(
      /<Relationship\b[^>]*Target="calcChain\.xml"[^>]*\/>/,
      '',
    )
    if (strippedRels !== workbookRels) {
      pkg.write(workbookRelsPath, strippedRels)
      touchedEntries.add(workbookRelsPath)
    }
  }

  // Sheet-level surgery runs last: every worksheet and chart part is already
  // in its final content, so rename rewrites and removal guards see the
  // saved state.
  if (sheetPlan !== undefined) {
    workbookXml = await applySheetPlanToPackage(
      pkg,
      sheetPlan,
      additions,
      workbookXml,
      touchedEntries,
    )
  }

  const stableHyperlinkIdentities = hyperlinkEdits.flatMap((sheet) => sheet.stableIdentities ?? [])
  if (
    hyperlinkEdits.some((sheet) => sheet.stableIdentities !== undefined) ||
    formatMetadataState !== undefined
  ) {
    const identities = hyperlinkEdits.some((sheet) => sheet.stableIdentities !== undefined)
      ? stableHyperlinkIdentities
      : ((await readSheetFormatMetadata(pkg))?.hyperlinks ?? [])
    await writeSheetFormatHyperlinkMetadata(pkg, identities, touchedEntries, formatMetadataState)
  }

  if (definedNamesState !== null) {
    workbookXml = applyDefinedNamesState(workbookXml, definedNamesState)
  }

  // Print areas / title rows are sheet-scoped _xlnm names; they apply to the
  // final workbook.xml (post sheet-plan, post defined-names rewrite — which
  // keeps _xlnm entries verbatim).
  const printAreas = pageSetupStates
    .filter((state) => state.printArea !== undefined || state.printTitles !== undefined)
    .map((state) => ({
      sheetName: state.sheetName,
      printArea: state.printArea,
      printTitles: state.printTitles,
    }))
  if (printAreas.length > 0) {
    workbookXml = applyPrintAreas(workbookXml, printAreas)
  }

  // Native pivot graph changes run last: their worksheet rels ride the package
  // overlay, and workbook.xml is patched only after all sheet management work.
  if (pivotRemovals.length > 0) {
    const resolvedRemovals = []
    for (const removal of pivotRemovals) {
      resolvedRemovals.push({
        worksheetPath:
          additionPaths.get(removal.sheetName) ??
          (await resolveWorksheetPath(pkg, removal.sheetName)),
        pivotTablePath: removal.pivotTablePath,
        cacheDefinitionPath: removal.cacheDefinitionPath,
      })
    }
    workbookXml = await applyPivotRemovals(pkg, resolvedRemovals, workbookXml, touchedEntries)
  }

  if (pivotAdditions.length > 0) {
    const resolvedPivots = []
    for (const addition of pivotAdditions) {
      resolvedPivots.push({
        worksheetPath:
          additionPaths.get(addition.sheetName) ??
          (await resolveWorksheetPath(pkg, addition.sheetName)),
        sourceSheetName: addition.sourceSheetName,
        sourceArea: addition.sourceArea,
        location: addition.location,
        name: addition.name,
        fieldNames: addition.fieldNames,
        rowFieldIndices: addition.rowFieldIndices,
        columnFieldIndex: addition.columnFieldIndex,
        pageFieldIndices: addition.pageFieldIndices,
        rowItems: addition.rowItems,
        rowLevelItems: addition.rowLevelItems,
        rowLines: addition.rowLines,
        columnItems: addition.columnItems,
        columnFieldIndices: addition.columnFieldIndices,
        colLevelItems: addition.colLevelItems,
        colLines: addition.colLines,
        groupings: addition.groupings,
        filters: addition.filters,
        rowHiddenItems: addition.rowHiddenItems,
        colHiddenItems: addition.colHiddenItems,
        values: addition.values,
      })
    }
    workbookXml = await applyPivotAdditions(pkg, resolvedPivots, workbookXml, touchedEntries)
  }

  // Excel trusts cached formula values on open, so formulas that depend on an
  // edited cell would show stale results without a forced recalculation.
  workbookXml = ensureFullCalcOnLoad(workbookXml)
  if (workbookXml !== originalWorkbookXml) {
    pkg.write(workbookPath, workbookXml)
    touchedEntries.add(workbookPath)
  }

  return pkg.toPlan(touchedEntries)
}

/// Assigns non-colliding part paths, sheetId attributes, and relationship
/// ids to the sheets being added.
async function allocateAddedSheets(
  pkg: PackageEditor,
  names: readonly string[],
): Promise<SheetAllocation[]> {
  if (names.length === 0) return []
  const workbookXml = await pkg.readText('xl/workbook.xml')
  const relationshipsXml = await pkg.readText('xl/_rels/workbook.xml.rels')
  let nextPartNumber = 1
  for (const path of await pkg.paths()) {
    const match = /^xl\/worksheets\/sheet([0-9]+)\.xml$/.exec(path)
    if (match) nextPartNumber = Math.max(nextPartNumber, Number(match[1]) + 1)
  }
  const nextSheetId = maxSheetIdInWorkbook(workbookXml) + 1
  if (nextSheetId > 4_294_967_295 || names.length - 1 > 4_294_967_295 - nextSheetId) {
    throw new SheetEditError('Cannot allocate a worksheet sheetId beyond the OOXML UInt32 domain.')
  }
  const relationshipIds = allocateRelationshipIds(relationshipsXml, names.length)
  return names.map((name, index) => ({
    name,
    path: `xl/worksheets/sheet${nextPartNumber + index}.xml`,
    sheetId: nextSheetId + index,
    relationshipId: relationshipIds[index]!,
  }))
}

interface RemovableSheetChartGraph {
  readonly entries: readonly string[]
  readonly chartPaths: readonly string[]
  readonly contentTypePaths: readonly string[]
}

function removeWorksheetDrawingByRelationshipId(xml: string, relationshipId: string): string {
  for (const element of xml.match(/<(?:[A-Za-z_][\w.-]*:)?drawing\b[^>]*\/>\s*/g) ?? []) {
    const id = /\b(?:[A-Za-z_][\w.-]*:)?id\s*=\s*(["'])(.*?)\1/.exec(element)?.[2]
    if (id === relationshipId) return xml.replace(element, '')
  }
  throw new SheetEditError(`Copied worksheet is missing drawing relationship ${relationshipId}.`)
}

function relationshipOwnerPath(relsPath: string): string | undefined {
  const match = /^(.*)\/_rels\/([^/]+)\.rels$/.exec(relsPath)
  return match?.[1] === undefined || match[2] === undefined ? undefined : `${match[1]}/${match[2]}`
}

async function assertPartExclusivelyOwned(
  pkg: PackageEditor,
  partPath: string,
  ownerRelsPath: string,
  sheetName: string,
): Promise<void> {
  for (const path of await pkg.paths()) {
    if (path === ownerRelsPath || !path.endsWith('.rels')) continue
    const ownerPath = relationshipOwnerPath(path)
    if (ownerPath === undefined) continue
    const relationships = parseRelationshipsStrict(await pkg.readText(path), path)
    if (
      relationships.some(
        (relationship) =>
          relationship.targetMode === undefined &&
          resolveRelTarget(ownerPath, relationship.target) === partPath,
      )
    ) {
      throw new SheetEditError(
        `Sheet "${sheetName}" shares ${partPath} with another package part — deleting it is not supported.`,
      )
    }
  }
}

async function inspectRemovableSheetChartGraph(
  pkg: PackageEditor,
  worksheetPath: string,
  sheetName: string,
): Promise<RemovableSheetChartGraph> {
  const sheetRelsPath = relsPathFor(worksheetPath)
  if (!(await pkg.has(sheetRelsPath))) {
    return { entries: [], chartPaths: [], contentTypePaths: [] }
  }
  const sheetRelationships = parseRelationshipsStrict(
    await pkg.readText(sheetRelsPath),
    sheetRelsPath,
  )
  const drawingRelationships = sheetRelationships.filter((relationship) =>
    relationship.type.endsWith('/drawing'),
  )
  if (
    sheetRelationships.some(
      (relationship) =>
        !relationship.type.endsWith('/hyperlink') &&
        !relationship.type.endsWith('/printerSettings') &&
        !relationship.type.endsWith('/drawing'),
    ) ||
    drawingRelationships.length > 1
  ) {
    throw new SheetEditError(
      `Sheet "${sheetName}" carries images, tables, comments, pivots, or an unsupported drawing graph — deleting it is not supported yet.`,
    )
  }
  if (drawingRelationships.length === 0) {
    return { entries: [sheetRelsPath], chartPaths: [], contentTypePaths: [] }
  }

  const drawingRelationship = drawingRelationships[0]!
  if (drawingRelationship.targetMode !== undefined) {
    throw new SheetEditError(`Sheet "${sheetName}" has an external drawing relationship.`)
  }
  const drawingPath = resolveRelTarget(worksheetPath, drawingRelationship.target)
  const drawingRelsPath = relsPathFor(drawingPath)
  if (!(await pkg.has(drawingPath)) || !(await pkg.has(drawingRelsPath))) {
    throw new SheetEditError(`Sheet "${sheetName}" has an incomplete chart drawing graph.`)
  }
  await assertPartExclusivelyOwned(pkg, drawingPath, sheetRelsPath, sheetName)
  const drawingXml = await pkg.readText(drawingPath)
  const anchors = drawingXml.match(
    /<xdr:(twoCellAnchor|oneCellAnchor|absoluteAnchor)\b[\s\S]*?<\/xdr:\1>/g,
  )
  if (
    anchors === null ||
    anchors.length === 0 ||
    anchors.some(
      (anchor) =>
        !/<c:chart\b[^>]*\br:id="[^"]+"/.test(anchor) ||
        /<xdr:(?:pic|sp|cxnSp|grpSp)\b/.test(anchor),
    )
  ) {
    throw new SheetEditError(
      `Sheet "${sheetName}" carries a non-chart drawing — deleting it is not supported yet.`,
    )
  }
  const drawingRelationshipsPart = parseRelationshipsStrict(
    await pkg.readText(drawingRelsPath),
    drawingRelsPath,
  )
  if (
    drawingRelationshipsPart.length !== anchors.length ||
    drawingRelationshipsPart.some(
      (relationship) =>
        relationship.targetMode !== undefined || !relationship.type.endsWith('/chart'),
    ) ||
    drawingRelationshipsPart.some(
      (relationship) => !drawingXml.includes(`r:id="${relationship.id}"`),
    )
  ) {
    throw new SheetEditError(
      `Sheet "${sheetName}" carries images or an unsupported drawing relationship — deleting it is not supported yet.`,
    )
  }

  const chartPaths: string[] = []
  const entries = [sheetRelsPath, drawingPath, drawingRelsPath]
  for (const relationship of drawingRelationshipsPart) {
    const chartPath = resolveRelTarget(drawingPath, relationship.target)
    if (!(await pkg.has(chartPath))) {
      throw new SheetEditError(`Sheet "${sheetName}" has a missing chart part ${chartPath}.`)
    }
    await assertPartExclusivelyOwned(pkg, chartPath, drawingRelsPath, sheetName)
    chartPaths.push(chartPath)
    entries.push(chartPath)
    const chartRelsPath = relsPathFor(chartPath)
    if (await pkg.has(chartRelsPath)) entries.push(chartRelsPath)
  }
  return {
    entries,
    chartPaths,
    contentTypePaths: [drawingPath, ...chartPaths],
  }
}

async function applySheetPlanToPackage(
  pkg: PackageEditor,
  plan: SheetEditPlan,
  additions: readonly SheetAllocation[],
  workbookXml: string,
  touchedEntries: Set<string>,
): Promise<string> {
  const elements = parseSheetElements(workbookXml)
  const originalNames = elements.map((element) => element.name)
  const originalSet = new Set(originalNames)
  const renameByOriginal = new Map(plan.renames.map((rename) => [rename.sheetName, rename.newName]))
  for (const rename of plan.renames) {
    validateSheetName(rename.newName)
    if (!originalSet.has(rename.sheetName)) {
      throw new SheetEditError(`Sheet "${rename.sheetName}" was not found in the workbook.`)
    }
  }
  for (const addition of additions) validateSheetName(addition.name)
  for (const removal of plan.removals) {
    if (!originalSet.has(removal)) {
      throw new SheetEditError(`Sheet "${removal}" was not found in the workbook.`)
    }
    if (renameByOriginal.has(removal)) {
      throw new SheetEditError(`Sheet "${removal}" cannot be renamed and removed in one save.`)
    }
  }
  const finalNames = [
    ...originalNames
      .filter((name) => !plan.removals.includes(name))
      .map((name) => renameByOriginal.get(name) ?? name),
    ...additions.map((addition) => addition.name),
  ]
  if (new Set(finalNames.map(sheetNameKey)).size !== finalNames.length) {
    throw new SheetEditError('Two sheets would end up with the same name — aborted.')
  }

  const removalPaths = new Map<string, string>()
  const removalGraphs = new Map<string, RemovableSheetChartGraph>()
  for (const removal of plan.removals) {
    const worksheetPath = await resolveWorksheetPath(pkg, removal)
    removalPaths.set(removal, worksheetPath)
    removalGraphs.set(removal, await inspectRemovableSheetChartGraph(pkg, worksheetPath, removal))
  }
  const removedChartPaths = new Set(
    [...removalGraphs.values()].flatMap((graph) => [...graph.chartPaths]),
  )
  const removedPathSet = new Set(removalPaths.values())
  const packagePaths = await pkg.paths()
  const survivingWorksheetPaths = packagePaths.filter(
    (path) => /^xl\/worksheets\/[^/]+\.xml$/.test(path) && !removedPathSet.has(path),
  )
  const chartPaths = packagePaths.filter(
    (path) => path.startsWith('xl/charts/') && path.endsWith('.xml'),
  )

  // Removals fail closed while every reference to the sheet is still intact.
  const removedLocalIds = new Set(
    originalNames.flatMap((name, index) => (plan.removals.includes(name) ? [index] : [])),
  )
  for (const removal of plan.removals) {
    for (const path of survivingWorksheetPaths) {
      if (!(await pkg.canPatch(path))) {
        if (await pkg.containsText(path, removal)) {
          throw new SheetEditError(
            `Another sheet's formulas reference "${removal}" — deleting it is not allowed.`,
          )
        }
        continue
      }
      if (worksheetReferencesSheet(await pkg.readText(path), removal)) {
        throw new SheetEditError(
          `Another sheet's formulas reference "${removal}" — deleting it is not allowed.`,
        )
      }
    }
    for (const chartPath of chartPaths) {
      if (removedChartPaths.has(chartPath)) continue
      if (chartReferencesSheet(await pkg.readText(chartPath), removal)) {
        throw new SheetEditError(
          `A chart reads its data from "${removal}" — deleting it is not allowed.`,
        )
      }
    }
    if (definedNamesReferenceSheet(workbookXml, removal, removedLocalIds)) {
      throw new SheetEditError(
        `A workbook defined name references "${removal}" — deleting it is not allowed.`,
      )
    }
    const removalPath = removalPaths.get(removal) ?? ''
    for (const entry of removalGraphs.get(removal)?.entries ?? []) pkg.remove(entry)
    pkg.remove(removalPath)
  }

  // Renames rewrite every qualified reference in the surviving parts.
  for (const rename of plan.renames) {
    for (const path of survivingWorksheetPaths) {
      if (!(await pkg.canPatch(path))) {
        if (await pkg.containsText(path, rename.sheetName)) {
          throw new SheetEditError(
            `${path} references "${rename.sheetName}" but is too large to rewrite — ` +
              'renaming this sheet cannot be saved.',
          )
        }
        continue
      }
      const xml = await pkg.readText(path)
      const renamed = renameSheetReferencesInWorksheet(xml, rename.sheetName, rename.newName)
      if (renamed !== xml) {
        pkg.write(path, renamed)
        touchedEntries.add(path)
      }
    }
    for (const chartPath of chartPaths) {
      const xml = await pkg.readText(chartPath)
      const renamed = renameSheetReferencesInChart(xml, rename.sheetName, rename.newName)
      if (renamed !== xml) {
        pkg.write(chartPath, renamed)
        touchedEntries.add(chartPath)
      }
    }
    workbookXml = renameSheetReferencesInDefinedNames(workbookXml, rename.sheetName, rename.newName)
  }

  const relationshipsPath = 'xl/_rels/workbook.xml.rels'
  const originalRelationships = await pkg.readText(relationshipsPath)
  let relationshipsXml = originalRelationships
  for (const removal of plan.removals) {
    const relationshipId = elements.find((element) => element.name === removal)?.relationshipId
    if (relationshipId) relationshipsXml = removeRelationshipById(relationshipsXml, relationshipId)
  }
  for (const addition of additions) {
    relationshipsXml = addWorksheetRelationship(
      relationshipsXml,
      addition.relationshipId,
      addition.path.replace(/^xl\//, ''),
    )
  }
  if (relationshipsXml !== originalRelationships) {
    pkg.write(relationshipsPath, relationshipsXml)
    touchedEntries.add(relationshipsPath)
  }

  const contentTypesPath = '[Content_Types].xml'
  const originalContentTypes = await pkg.readText(contentTypesPath)
  let contentTypesXml = originalContentTypes
  for (const removal of plan.removals) {
    contentTypesXml = removeWorksheetOverride(contentTypesXml, removalPaths.get(removal) ?? '')
    for (const path of removalGraphs.get(removal)?.contentTypePaths ?? []) {
      contentTypesXml = removeWorksheetOverride(contentTypesXml, path)
    }
  }
  for (const addition of additions) {
    contentTypesXml = addWorksheetOverride(contentTypesXml, addition.path)
  }
  if (contentTypesXml !== originalContentTypes) {
    pkg.write(contentTypesPath, contentTypesXml)
    touchedEntries.add(contentTypesPath)
  }

  return applySheetPlanToWorkbookXml(workbookXml, plan, additions)
}

/// Fails closed when a mutation altered any package entry it did not intend
/// to touch, or dropped/created entries beyond the declared removals and
/// additions.
export function assertOnlyTouchedEntriesChanged(mutation: XlsxMutation): void {
  const touched = new Set(mutation.touchedEntries)
  const removed = new Set(mutation.removedEntries)
  const added = new Set(mutation.addedEntries)
  const before = new Set(mutation.beforeEntries.map((entry) => entry.path))
  const after = new Map(mutation.afterEntries.map((entry) => [entry.path, entry.sha256]))
  if (mutation.beforeEntries.length !== mutation.afterEntries.length + removed.size - added.size) {
    throw new Error('Saving would change the workbook package structure — aborted.')
  }
  for (const entry of mutation.beforeEntries) {
    const afterHash = after.get(entry.path)
    if (afterHash === undefined) {
      if (removed.has(entry.path)) continue
      throw new Error(`Saving would drop ${entry.path} — aborted.`)
    }
    if (removed.has(entry.path)) {
      throw new Error(`Saving should have removed ${entry.path} but did not — aborted.`)
    }
    if (!touched.has(entry.path) && afterHash !== entry.sha256) {
      throw new Error(`Saving would unexpectedly modify ${entry.path} — aborted.`)
    }
  }
  for (const path of added) {
    if (before.has(path)) {
      throw new Error(`Saving should have created ${path} but it already existed — aborted.`)
    }
    if (!after.has(path)) {
      throw new Error(`Saving should have created ${path} but did not — aborted.`)
    }
  }
  for (const entry of mutation.afterEntries) {
    if (!before.has(entry.path) && !added.has(entry.path)) {
      throw new Error(`Saving would unexpectedly create ${entry.path} — aborted.`)
    }
  }
}

export function toA1Address(row: number, column: number): string {
  if (!Number.isInteger(row) || row < 0 || !Number.isInteger(column) || column < 0) {
    throw new Error(`Invalid cell coordinates: ${row},${column}`)
  }
  let letters = ''
  let remaining = column + 1
  while (remaining > 0) {
    remaining -= 1
    letters = String.fromCharCode(65 + (remaining % 26)) + letters
    remaining = Math.floor(remaining / 26)
  }
  return `${letters}${row + 1}`
}

export async function writeXlsxAtomically(path: string, buffer: Buffer): Promise<void> {
  const temporaryPath = join(dirname(path), `.${crypto.randomUUID()}.tmp.xlsx`)
  try {
    await writeFile(temporaryPath, buffer, { flag: 'wx' })
    const handle = await open(temporaryPath, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporaryPath, path)
  } catch (error: unknown) {
    await rm(temporaryPath, { force: true })
    throw error
  }
}

export async function mutateXlsxFile(
  path: string,
  expectedSha256: string,
  plan: ChangePlan,
  sheetNamesById: Readonly<Record<string, string>>,
): Promise<XlsxMutation> {
  const source = await readFile(path)
  if (sha256(source) !== expectedSha256) {
    throw new Error('The workbook changed on disk after preview.')
  }
  const mutation = await applyPlanToXlsx(source, plan, sheetNamesById)
  await writeXlsxAtomically(path, mutation.buffer)
  return mutation
}

export function sha256(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex')
}

async function loadSafeZip(buffer: Buffer): Promise<JSZip> {
  const eocd = assertUniqueZipPartNames(buffer)
  const commentLength = buffer.readUInt16LE(eocd + 20)
  let jszipBuffer = buffer
  if (commentLength > 0) {
    jszipBuffer = Buffer.from(buffer.subarray(0, eocd + 22))
    jszipBuffer.writeUInt16LE(0, eocd + 20)
  }
  const zip = await JSZip.loadAsync(jszipBuffer, { checkCRC32: true })
  const paths = Object.keys(zip.files)
  if (paths.length > MAX_ENTRY_COUNT) throw new Error('Workbook contains too many ZIP entries.')
  if (paths.some((path) => path.startsWith('/') || path.split('/').includes('..'))) {
    throw new Error('Workbook contains an unsafe ZIP path.')
  }
  return zip
}

function assertUniqueZipPartNames(buffer: Buffer): number {
  const minimum = Math.max(0, buffer.length - 65_557)
  let eocd = -1
  for (let candidate = buffer.length - 4; candidate >= minimum; candidate -= 1) {
    if (buffer.readUInt32LE(candidate) !== 0x06054b50 || candidate + 22 > buffer.length) {
      continue
    }
    const commentLength = buffer.readUInt16LE(candidate + 20)
    if (candidate + 22 + commentLength !== buffer.length) continue
    const disk = buffer.readUInt16LE(candidate + 4)
    const centralDisk = buffer.readUInt16LE(candidate + 6)
    const diskEntries = buffer.readUInt16LE(candidate + 8)
    const totalEntries = buffer.readUInt16LE(candidate + 10)
    const centralSize = buffer.readUInt32LE(candidate + 12)
    const centralOffset = buffer.readUInt32LE(candidate + 16)
    if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
      throw new Error('Workbook ZIP64 central directory is unsupported.')
    }
    if (
      disk !== 0 ||
      centralDisk !== 0 ||
      diskEntries !== totalEntries ||
      centralOffset > candidate ||
      centralSize > candidate - centralOffset ||
      centralOffset + centralSize !== candidate
    ) {
      continue
    }
    eocd = candidate
    break
  }
  if (eocd < 0) throw new Error('Workbook ZIP central directory is missing or malformed.')
  const disk = buffer.readUInt16LE(eocd + 4)
  const centralDisk = buffer.readUInt16LE(eocd + 6)
  const diskEntries = buffer.readUInt16LE(eocd + 8)
  const totalEntries = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (
    disk !== 0 ||
    centralDisk !== 0 ||
    diskEntries !== totalEntries ||
    centralOffset + centralSize !== eocd
  ) {
    throw new Error('Workbook ZIP central directory is unsupported.')
  }
  const names = new Set<string>()
  let offset = centralOffset
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > eocd || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Workbook ZIP central directory is malformed.')
    }
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const end = offset + 46 + nameLength + extraLength + commentLength
    if (nameLength < 1 || end > eocd) {
      throw new Error('Workbook ZIP central directory is malformed.')
    }
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    if (name.includes('\ufffd')) throw new Error('Workbook ZIP part name is not valid UTF-8.')
    if (names.has(name)) throw new Error(`Workbook ZIP contains duplicate part ${name}.`)
    names.add(name)
    offset = end
  }
  if (offset !== eocd) throw new Error('Workbook ZIP central directory is malformed.')
  return eocd
}

async function readTextEntry(zip: JSZip, path: string): Promise<string> {
  const entry = zip.file(path)
  if (!entry) throw new Error(`Workbook is missing ${path}.`)
  return entry.async('text')
}

/// Drawing anchors and table ranges live in sibling parts wired through the
/// worksheet rels; they must shift with the same structural op batch or the
/// sheet's visuals and tables would drift.
async function shiftAnchoredSheetParts(
  pkg: PackageEditor,
  worksheetPath: string,
  worksheetXml: string,
  ops: readonly StructuralOp[],
  touchedEntries: Set<string>,
): Promise<void> {
  if (!ops.some(isShiftingOp)) return
  if (/<(?:[^\s<>/:]+:)?extLst(?:\s|\/?\s*>)/u.test(worksheetXml)) {
    throw new StructuralShiftError('opaque worksheet extensions cannot be shifted safely')
  }
  if (
    /<(?:[^\s<>/:]+:)?(?:legacyDrawing|legacyDrawingHF|controls|oleObjects)(?:\s|\/?\s*>)/u.test(
      worksheetXml,
    )
  ) {
    throw new StructuralShiftError(
      'worksheet notes, VML drawings, or controls cannot be shifted safely',
    )
  }
  const parts: Array<{ relId: string; kind: 'drawing' | 'table' }> = []
  const drawingRelId = /<drawing\b[^>]*\br:id="([^"]+)"/.exec(worksheetXml)?.[1]
  if (drawingRelId !== undefined) parts.push({ relId: drawingRelId, kind: 'drawing' })
  for (const match of worksheetXml.matchAll(/<tablePart\b[^>]*\br:id="([^"]+)"/g)) {
    if (match[1] !== undefined) parts.push({ relId: match[1], kind: 'table' })
  }
  if (parts.length === 0) return
  const relsPath = relsPathFor(worksheetPath)
  if (!(await pkg.has(relsPath))) {
    throw new StructuralShiftError(
      `${worksheetPath} has anchored parts but ${relsPath} is missing — ` +
        'rows/columns cannot shift here.',
    )
  }
  const relsXml = await pkg.readText(relsPath)
  for (const { relId, kind } of parts) {
    // Two-step lookup: attribute order varies by producer (openpyxl puts
    // Target before Id), so never assume Id precedes Target.
    const relationshipXml = new RegExp(
      `<Relationship\\b[^>]*\\bId="${escapeRegExp(relId)}"[^>]*/?>`,
    ).exec(relsXml)?.[0]
    const target =
      relationshipXml === undefined ? undefined : /\bTarget="([^"]+)"/.exec(relationshipXml)?.[1]
    if (target === undefined) {
      throw new StructuralShiftError(
        `${worksheetPath} references ${kind} ${relId} but its relationship is missing — ` +
          'rows/columns cannot shift here.',
      )
    }
    const partPath = resolveRelTarget(worksheetPath, target)
    if (!(await pkg.canPatch(partPath))) {
      throw new StructuralShiftError(
        `${partPath} is too large to rewrite — rows/columns cannot shift here.`,
      )
    }
    const xml = await pkg.readText(partPath)
    const shifted = kind === 'drawing' ? shiftDrawingAnchors(xml, ops) : shiftTablePart(xml, ops)
    if (shifted === xml) continue
    pkg.write(partPath, shifted)
    touchedEntries.add(partPath)
  }
}

/// Attribute order and entity encoding in <sheet> elements vary by producer,
/// so never pattern-match the serialized XML for a name — parse each element
/// and compare decoded names instead (issue #10: valid workbooks failed to
/// save because r:id preceded name, or the name used numeric char refs).
function findSheetElement(workbookXml: string, sheetName: string): SheetElement | undefined {
  return parseSheetElements(workbookXml).find((element) => element.name === sheetName)
}

async function resolveWorksheetPath(
  reader: Pick<EntrySource, 'readText'>,
  sheetName: string,
): Promise<string> {
  const workbookXml = await reader.readText('xl/workbook.xml')
  const relationshipId = findSheetElement(workbookXml, sheetName)?.relationshipId
  if (relationshipId === undefined)
    throw new Error(`Sheet "${sheetName}" was not found in workbook.xml.`)

  const relationshipsXml = await reader.readText('xl/_rels/workbook.xml.rels')
  // Attribute order and quote style vary by producer, so select the element
  // by its parsed Id and then parse Target independently.
  const relationshipXml = [...relationshipsXml.matchAll(/<Relationship\b[^>]*\/?>/g)]
    .map((match) => match[0])
    .find((element) => readXmlAttribute(element, 'Id') === relationshipId)
  const targetValue =
    relationshipXml === undefined ? undefined : readXmlAttribute(relationshipXml, 'Target')
  if (!targetValue) throw new Error(`Relationship ${relationshipId} was not found.`)
  const target = targetValue.replace(/^\/?xl\//, '')
  return `xl/${target.replace(/^\.\//, '')}`
}

function replaceSheetName(workbookXml: string, before: string, after: string): string {
  const element = findSheetElement(workbookXml, before)
  if (!element) throw new Error(`Sheet "${before}" was not found.`)
  const renamedXml = element.xml.replace(
    /(\bname=")[^"]*(")/,
    (_match, prefix: string, suffix: string) => `${prefix}${escapeXmlAttribute(after)}${suffix}`,
  )
  return workbookXml.replace(element.xml, () => renamedXml)
}

function readCellStyleIndex(worksheetXml: string, address: string): number | undefined {
  const match = new RegExp(`<c\\b([^>]*)\\br="${address}"([^>]*?)[/>]`).exec(worksheetXml)
  if (!match) return undefined
  const index = readXmlAttribute(`${match[1] ?? ''} ${match[2] ?? ''}`, 's')
  return index === undefined ? undefined : Number(index)
}

function readEffectiveCellStyleIndex(worksheetXml: string, address: string): number | undefined {
  const direct = readCellStyleIndex(worksheetXml, address)
  if (direct !== undefined) return direct
  const coordinate = parseAddress(address)
  for (const row of worksheetXml.matchAll(/<row\b([^>]*)>/g)) {
    const attributes = row[1] ?? ''
    if (Number(readXmlAttribute(attributes, 'r')) !== coordinate.row + 1) continue
    const style = readXmlAttribute(attributes, 's')
    if (style !== undefined) return Number(style)
    break
  }
  for (const column of worksheetXml.matchAll(/<col\b([^>]*)\/?\s*>/g)) {
    const attributes = column[1] ?? ''
    const min = Number(readXmlAttribute(attributes, 'min')) - 1
    const max = Number(readXmlAttribute(attributes, 'max')) - 1
    if (coordinate.column < min || coordinate.column > max) continue
    const style = readXmlAttribute(attributes, 'style')
    if (style !== undefined) return Number(style)
  }
  return undefined
}

/// Sets only the style index of a cell, leaving its stored content (value,
/// type, formula) byte-for-byte untouched. Missing cells become empty styled
/// cells so formatting applies to blanks too.
function patchCellStyleOnly(
  worksheetXml: string,
  address: string,
  styleIndex: number | undefined,
  removeIfEmpty = false,
): string {
  if (styleIndex === undefined) return worksheetXml
  if (removeIfEmpty) {
    const removed = removeEmptyCell(worksheetXml, address)
    if (removed !== worksheetXml) return removed
  }
  const cellPattern = new RegExp(`(<c\\b[^>]*?\\br="${address}"[^>]*?)(\\s*/>|>)`)
  const existing = cellPattern.exec(worksheetXml)
  if (existing) {
    const opening = existing[1] ?? ''
    const patched = /\bs="[^"]*"/.test(opening)
      ? opening.replace(/\bs="[^"]*"/, () => `s="${styleIndex}"`)
      : opening.replace(`r="${address}"`, () => `r="${address}" s="${styleIndex}"`)
    return worksheetXml.replace(cellPattern, () => `${patched}${existing[2] ?? ''}`)
  }
  return insertMissingCell(worksheetXml, address, `<c r="${address}" s="${styleIndex}"/>`)
}

function removeEmptyCell(worksheetXml: string, address: string): string {
  const emptyCellPattern = new RegExp(`<c\\b[^>]*?\\br="${address}"[^>]*?(?:\\s*/>|>\\s*</c>)`)
  return worksheetXml.replace(emptyCellPattern, '')
}

/// Rewrites one cell in worksheet XML. The original cell's style index is
/// kept (or replaced by styleOverride) so edits don't strip formatting, and
/// missing cells or rows are inserted in ascending order (Excel expects
/// sorted sheetData).
function patchCellKeepingStyle(
  worksheetXml: string,
  address: string,
  cell: CellState,
  styleOverride?: number,
  rich?: readonly WorkbookRichRun[],
): string {
  const cellPattern = new RegExp(`<c\\b([^>]*)\\br="${address}"([^>]*?)(?:/>|>[\\s\\S]*?</c>)`)
  const existing = cellPattern.exec(worksheetXml)
  const rawStyleIndex =
    styleOverride !== undefined
      ? String(styleOverride)
      : existing
        ? readXmlAttribute(`${existing[1] ?? ''} ${existing[2] ?? ''}`, 's')
        : undefined
  // A raw zero style is still an explicit override. Removing it can make the
  // cell inherit a non-default row or column style, so preserve its exact
  // lexical spelling (for example `0`, `00`, or `+0`) when rewriting content.
  const styleIndex = rawStyleIndex
  const replacement = serializeStyledCell(address, cell, styleIndex, rich)
  // Function replacements throughout: user text can contain `$1`/`$&`, which
  // string replacements would expand as backreferences and corrupt the XML.
  if (existing) return worksheetXml.replace(cellPattern, () => replacement)
  if (replacement === '') return worksheetXml
  return insertMissingCell(worksheetXml, address, replacement)
}

/**
 * Refresh a formula cell's cached value: replace (or insert) <v> inside the existing
 * <c>, keeping <f> and every attribute. Cells that don't exist or aren't formulas are
 * left alone — the recalc overlay only ever names formula cells, and a cell the user
 * turned into a literal must keep the literal.
 */
function patchFormulaCachedValue(
  worksheetXml: string,
  address: string,
  value: string | number | boolean | null,
): string {
  // Paired form only: a self-closing <c/> has no formula to keep.
  const cellPattern = new RegExp(`<c\\b([^>]*)\\br="${address}"([^>]*)>([\\s\\S]*?)</c>`)
  const existing = cellPattern.exec(worksheetXml)
  if (!existing) return worksheetXml
  const body = existing[3] ?? ''
  if (!/<f[\s/>]/.test(body)) return worksheetXml
  const attrs = `${existing[1] ?? ''}${existing[2] ?? ''}`
  // Formula results carry t="str" for text, no t (numeric default) otherwise;
  // booleans use t="b" with 1/0. A null result drops the cached value entirely.
  const numeric = typeof value === 'number' && Number.isFinite(value)
  const stripped = attrs.replace(/\st="[^"]*"/g, '')
  let typeAttr = ''
  let valueXml = ''
  if (numeric) {
    valueXml = `<v>${value}</v>`
  } else if (typeof value === 'boolean') {
    typeAttr = ' t="b"'
    valueXml = `<v>${value ? 1 : 0}</v>`
  } else if (typeof value === 'string') {
    typeAttr = ' t="str"'
    valueXml = `<v>${escapeXmlText(String(value))}</v>`
  }
  // Keep <f> (and any other children apart from the cached value) verbatim.
  const kept = body.replace(/<v\b[^>]*\/>|<v\b[^>]*>[\s\S]*?<\/v>/g, '')
  const replacement = `<c r="${address}"${stripped}${typeAttr}>${kept}${valueXml}</c>`
  return worksheetXml.replace(cellPattern, () => replacement)
}

function insertMissingCell(worksheetXml: string, address: string, cellXml: string): string {
  const rowNumber = Number(/[1-9][0-9]*$/.exec(address)?.[0])
  if (!Number.isFinite(rowNumber)) throw new Error(`Invalid cell address: ${address}`)
  const targetColumn = parseA1Column(address)
  const rowPattern = new RegExp(`<row\\b([^>]*?\\br="${rowNumber}"[^>]*?)(/>|>([\\s\\S]*?)</row>)`)
  const rowMatch = rowPattern.exec(worksheetXml)
  if (rowMatch) {
    const attributes = rowMatch[1] ?? ''
    const body = rowMatch[2] === '/>' ? '' : (rowMatch[3] ?? '')
    return worksheetXml.replace(
      rowPattern,
      () => `<row${attributes}>${insertCellInColumnOrder(body, cellXml, targetColumn)}</row>`,
    )
  }
  return insertRowInOrder(worksheetXml, rowNumber, cellXml)
}

function insertCellInColumnOrder(rowBody: string, cellXml: string, targetColumn: number): string {
  const siblingPattern = /<c\b[^>]*?\br="([A-Z]{1,3})[1-9][0-9]*"/g
  let match: RegExpExecArray | null
  while ((match = siblingPattern.exec(rowBody)) !== null) {
    if (lettersToColumn(match[1] ?? '') > targetColumn) {
      return rowBody.slice(0, match.index) + cellXml + rowBody.slice(match.index)
    }
  }
  return rowBody + cellXml
}

function insertRowInOrder(worksheetXml: string, rowNumber: number, cellXml: string): string {
  const newRow = `<row r="${rowNumber}">${cellXml}</row>`
  const rowStartPattern = /<row\b[^>]*?\br="([1-9][0-9]*)"/g
  let match: RegExpExecArray | null
  while ((match = rowStartPattern.exec(worksheetXml)) !== null) {
    if (Number(match[1]) > rowNumber) {
      return worksheetXml.slice(0, match.index) + newRow + worksheetXml.slice(match.index)
    }
  }
  if (worksheetXml.includes('</sheetData>')) {
    return worksheetXml.replace('</sheetData>', () => `${newRow}</sheetData>`)
  }
  const emptySheetData = /<sheetData\s*\/>/
  if (emptySheetData.test(worksheetXml)) {
    return worksheetXml.replace(emptySheetData, () => `<sheetData>${newRow}</sheetData>`)
  }
  throw new Error('Worksheet has no sheetData element.')
}

/// The sidecar uses worksheet dimension metadata to choose the streamable
/// viewport. Some minimal workbooks start at A1:A1; after inserting cells the
/// dimension must grow too, or a successful save appears to lose every cell
/// outside A1 when the workbook is reopened.
function expandWorksheetDimensionToCells(worksheetXml: string): string {
  let maximumRow = 1
  let maximumColumn = 0
  const include = (reference: string): void => {
    const cleaned = reference.replace(/\$/g, '')
    const cell = /^([A-Z]{1,3})([1-9][0-9]*)$/.exec(cleaned)
    if (!cell?.[1] || !cell[2]) return
    const row = Number(cell[2])
    const column = lettersToColumn(cell[1])
    maximumRow = Math.max(maximumRow, row)
    maximumColumn = Math.max(maximumColumn, column)
  }

  const dimension = /<dimension\b[^>]*\bref="([^"]+)"[^>]*\/?>/.exec(worksheetXml)
  if (dimension?.[1]) {
    for (const reference of dimension[1].split(':')) include(reference)
  }
  for (const match of worksheetXml.matchAll(/<c\b[^>]*\br="([A-Z]{1,3}[1-9][0-9]*)"/g)) {
    if (match[1]) include(match[1])
  }

  const last = toA1Address(maximumRow - 1, maximumColumn)
  const reference = last === 'A1' ? 'A1' : `A1:${last}`
  if (dimension) {
    return worksheetXml.replace(/(<dimension\b[^>]*\bref=")[^"]+("[^>]*\/?>)/, `$1${reference}$2`)
  }
  return worksheetXml.replace(/(<worksheet\b[^>]*>)/, `$1<dimension ref="${reference}"/>`)
}

function serializeStyledCell(
  address: string,
  cell: CellState,
  styleIndex: string | undefined,
  rich?: readonly WorkbookRichRun[],
): string {
  const style = styleIndex === undefined ? '' : ` s="${styleIndex}"`
  if (cell.formula) {
    const cached = cell.formulaCachedValue ?? (cell.value === null ? undefined : cell.value)
    const type =
      typeof cached === 'string' ? ' t="str"' : typeof cached === 'boolean' ? ' t="b"' : ''
    const value =
      cached === undefined || cached === null
        ? ''
        : `<v>${escapeXmlText(typeof cached === 'boolean' ? (cached ? '1' : '0') : String(cached))}</v>`
    return `<c r="${address}"${style}${type}><f>${escapeXmlText(cell.formula.replace(/^=/, ''))}</f>${value}</c>`
  }
  if (cell.value === null) {
    // A cleared cell keeps its formatting only if it keeps a style index.
    return styleIndex === undefined ? '' : `<c r="${address}"${style}/>`
  }
  if (typeof cell.value === 'string') {
    if (rich && rich.length > 0) {
      const runs = rich
        .map(
          (run) =>
            `<r>${serializeRunProperties(run)}<t xml:space="preserve">${escapeXmlText(run.text)}</t></r>`,
        )
        .join('')
      return `<c r="${address}"${style} t="inlineStr"><is>${runs}</is></c>`
    }
    return `<c r="${address}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeXmlText(cell.value)}</t></is></c>`
  }
  if (typeof cell.value === 'boolean') {
    return `<c r="${address}"${style} t="b"><v>${cell.value ? 1 : 0}</v></c>`
  }
  return `<c r="${address}"${style}><v>${cell.value}</v></c>`
}

/// `<rPr>` for one inline-string run; empty string when the run is plain.
function serializeRunProperties(run: WorkbookRichRun): string {
  const parts: string[] = []
  if (run.bold) parts.push('<b/>')
  if (run.italic) parts.push('<i/>')
  if (run.strikethrough) parts.push('<strike/>')
  if (run.underline) parts.push('<u/>')
  if (run.size !== undefined) parts.push(`<sz val="${run.size}"/>`)
  if (run.color !== undefined) {
    const hex = run.color.replace(/^#/, '').toUpperCase()
    if (/^[0-9A-F]{6}$/.test(hex)) parts.push(`<color rgb="FF${hex}"/>`)
  }
  if (run.family !== undefined) {
    parts.push(`<rFont val="${escapeXmlAttribute(run.family)}"/>`)
  }
  return parts.length === 0 ? '' : `<rPr>${parts.join('')}</rPr>`
}

function ensureFullCalcOnLoad(workbookXml: string): string {
  if (/<calcPr\b[^>]*\bfullCalcOnLoad="1"/.test(workbookXml)) return workbookXml
  if (/<calcPr\b/.test(workbookXml)) {
    return workbookXml.replace(
      /<calcPr\b([^>]*?)(\/?>)/,
      (_full, attributes: string, close: string) => {
        const cleaned = attributes.replace(/\s*fullCalcOnLoad="[^"]*"/, '')
        return `<calcPr${cleaned} fullCalcOnLoad="1"${close}`
      },
    )
  }
  // Schema order places calcPr after definedNames (or after sheets).
  const anchor = workbookXml.includes('</definedNames>') ? '</definedNames>' : '</sheets>'
  if (!workbookXml.includes(anchor)) return workbookXml
  return workbookXml.replace(anchor, `${anchor}<calcPr fullCalcOnLoad="1"/>`)
}

function parseA1Column(address: string): number {
  const letters = /^[A-Z]{1,3}/.exec(address)?.[0]
  if (!letters) throw new Error(`Invalid cell address: ${address}`)
  return lettersToColumn(letters)
}

function lettersToColumn(letters: string): number {
  let column = 0
  for (const character of letters) {
    column = column * 26 + character.charCodeAt(0) - 64
  }
  return column - 1
}

function parseCell(
  worksheetXml: string,
  address: string,
  sharedStrings: readonly string[],
): CellState {
  const cellPattern = new RegExp(`<c\\b([^>]*)\\br="${address}"([^>]*)(?:/>|>([\\s\\S]*?)</c>)`)
  const match = cellPattern.exec(worksheetXml)
  if (!match) return { value: null }
  const attributes = `${match[1] ?? ''}${match[2] ?? ''}`
  const body = match[3] ?? ''
  const formula = /<f(?:\s[^>]*[^/>])?>([\s\S]*?)<\/f>/.exec(body)?.[1]
  const type = readXmlAttribute(attributes, 't')
  if (formula !== undefined) {
    const formulaCachedValue = parseFormulaCachedValue(address, body, type, sharedStrings)
    return {
      value: null,
      formula: `=${decodeXmlText(formula)}`,
      ...(formulaCachedValue === undefined ? {} : { formulaCachedValue }),
    }
  }
  if (type === 's') {
    const rawValue = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1]
    const index = rawValue === undefined ? Number.NaN : Number(rawValue)
    if (!Number.isSafeInteger(index) || index < 0 || index >= sharedStrings.length) {
      throw new Error(`Shared-string cell ${address} has an invalid string index.`)
    }
    return { value: sharedStrings[index]! }
  }
  if (type === 'inlineStr') {
    const text = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/.exec(body)?.[1] ?? ''
    return { value: decodeXmlText(text) }
  }
  const rawValue = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1]
  if (rawValue === undefined) return { value: null }
  if (type === 'b') return { value: rawValue === '1' }
  const numericValue = Number(rawValue)
  if (!Number.isFinite(numericValue))
    throw new Error(`Cell ${address} has an unsupported numeric value.`)
  return { value: numericValue }
}

function parseWorksheetCells(
  worksheetXml: string,
  sharedStrings: readonly string[],
): Readonly<Record<string, CellState>> {
  const cells: Record<string, CellState> = {}
  const cellPattern = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
  let match: RegExpExecArray | null
  while ((match = cellPattern.exec(worksheetXml)) !== null) {
    const attributes = match[1] ?? ''
    const address = readXmlAttribute(attributes, 'r')
    if (!address || !/^[A-Z]{1,3}[1-9][0-9]{0,6}$/.test(address)) continue
    const body = match[2] ?? ''
    const formula = /<f(?:\s[^>]*[^/>])?>([\s\S]*?)<\/f>/.exec(body)?.[1]
    const type = readXmlAttribute(attributes, 't')
    if (formula !== undefined) {
      const formulaCachedValue = parseFormulaCachedValue(address, body, type, sharedStrings)
      cells[address] = {
        value: null,
        formula: `=${decodeXmlText(formula)}`,
        ...(formulaCachedValue === undefined ? {} : { formulaCachedValue }),
      }
      continue
    }
    if (type === 'inlineStr') {
      const text = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)]
        .map((textMatch) => decodeXmlText(textMatch[1] ?? ''))
        .join('')
      cells[address] = { value: text }
      continue
    }
    const rawValue = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1]
    if (rawValue === undefined) {
      cells[address] = { value: null }
    } else if (type === 's') {
      const index = Number(rawValue)
      cells[address] = { value: sharedStrings[index] ?? '' }
    } else if (type === 'b') {
      cells[address] = { value: rawValue === '1' }
    } else if (type === 'str') {
      cells[address] = { value: decodeXmlText(rawValue) }
    } else {
      const numericValue = Number(rawValue)
      cells[address] = {
        value: Number.isFinite(numericValue) ? numericValue : decodeXmlText(rawValue),
      }
    }
  }
  return cells
}

function parseFormulaCachedValue(
  address: string,
  body: string,
  type: string | undefined,
  sharedStrings: readonly string[],
): CellState['formulaCachedValue'] | undefined {
  const rawValue = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1]
  if (rawValue === undefined) return undefined
  if (type === 'str') return decodeXmlText(rawValue)
  if (type === 'b') return rawValue === '1'
  if (type === 'e') return undefined
  if (type === 'd') return decodeXmlText(rawValue)
  if (type === 's') {
    const index = Number(rawValue)
    if (!Number.isSafeInteger(index) || index < 0 || index >= sharedStrings.length) {
      throw new Error(`Formula cell ${address} has an invalid cached string index.`)
    }
    return sharedStrings[index]!
  }
  const numericValue = Number(rawValue)
  if (!Number.isFinite(numericValue)) {
    throw new Error(`Formula cell ${address} has an unsupported cached value.`)
  }
  return numericValue
}

function parseSheetHidden(sheetElement: string): boolean | undefined {
  const state = readXmlAttribute(sheetElement, 'state')
  return state === 'hidden' || state === 'veryHidden' ? true : undefined
}

function parseXmlBoolean(value: string | undefined): boolean | undefined {
  if (value === '1' || value === 'true') return true
  if (value === '0' || value === 'false') return false
  return undefined
}

function parseWorksheetDimensions(
  worksheetXml: string,
): Pick<WorksheetState, 'rowHeights' | 'colWidths' | 'hiddenRows' | 'hiddenColumns'> {
  const rowHeights: Record<string, number> = {}
  const hiddenRows: Record<string, boolean> = {}
  const rowPattern = /<row\b([^>]*?)(?:\/>|>)/g
  let rowMatch: RegExpExecArray | null
  while ((rowMatch = rowPattern.exec(worksheetXml)) !== null) {
    const attributes = rowMatch[1] ?? ''
    const row = parseXlsxDimensionIndex(readXmlAttribute(attributes, 'r'), 1_048_576)
    if (row === undefined) continue
    const rowKey = String(row)
    if (parseXmlBoolean(readXmlAttribute(attributes, 'hidden')) === true) hiddenRows[rowKey] = true
    if (parseXmlBoolean(readXmlAttribute(attributes, 'customHeight')) !== true) continue
    const height = parsePositiveFiniteNumber(readXmlAttribute(attributes, 'ht'))
    if (height !== undefined) rowHeights[rowKey] = height
  }

  const colWidths: Record<string, number> = {}
  const hiddenColumns: Record<string, boolean> = {}
  const colPattern = /<col\b([^>]*?)(?:\/>|>)/g
  let colMatch: RegExpExecArray | null
  while ((colMatch = colPattern.exec(worksheetXml)) !== null) {
    const attributes = colMatch[1] ?? ''
    const min = parseXlsxDimensionIndex(readXmlAttribute(attributes, 'min'), 16_384)
    const max = parseXlsxDimensionIndex(readXmlAttribute(attributes, 'max'), 16_384)
    if (min === undefined || max === undefined || min > max) continue
    const width =
      parseXmlBoolean(readXmlAttribute(attributes, 'customWidth')) === true
        ? parsePositiveFiniteNumber(readXmlAttribute(attributes, 'width'))
        : undefined
    const hidden = parseXmlBoolean(readXmlAttribute(attributes, 'hidden')) === true
    if (width === undefined && !hidden) continue
    for (let column = min; column <= max; column += 1) {
      const label = columnLabel(column - 1)
      if (width !== undefined) colWidths[label] = width
      if (hidden) hiddenColumns[label] = true
    }
  }

  return {
    ...(Object.keys(rowHeights).length > 0 ? { rowHeights } : {}),
    ...(Object.keys(colWidths).length > 0 ? { colWidths } : {}),
    ...(Object.keys(hiddenRows).length > 0 ? { hiddenRows } : {}),
    ...(Object.keys(hiddenColumns).length > 0 ? { hiddenColumns } : {}),
  }
}

function parseXlsxDimensionIndex(value: string | undefined, maximum: number): number | undefined {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed <= maximum ? parsed : undefined
}

function parsePositiveFiniteNumber(value: string | undefined): number | undefined {
  if (
    value === undefined ||
    !/^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(value)
  ) {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

async function readSharedStrings(source: EntrySource): Promise<readonly string[]> {
  if (!(await source.has('xl/sharedStrings.xml'))) return []
  const xml = await source.readText('xl/sharedStrings.xml')
  return [...xml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)].map((itemMatch) =>
    [...(itemMatch[1] ?? '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)]
      .map((textMatch) => decodeXmlText(textMatch[1] ?? ''))
      .join(''),
  )
}

function cellsEqual(left: CellState, right: CellState): boolean {
  return (
    left.value === right.value &&
    left.formula === right.formula &&
    left.formulaCachedValue === right.formulaCachedValue
  )
}

function escapeXmlText(input: string): string {
  return input.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

const XML_NAMED_ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  amp: '&',
}

/// Single-pass decode of the XML named entities plus numeric character
/// references (&#dd; / &#xhh;), which some producers use for non-ASCII text.
function decodeXmlText(input: string): string {
  return input.replace(
    /&(?:#x([0-9A-Fa-f]+)|#([0-9]+)|(quot|apos|lt|gt|amp));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (named !== undefined) return XML_NAMED_ENTITIES[named] ?? match
      const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(dec)
      return code <= 0x10ffff ? String.fromCodePoint(code) : match
    },
  )
}

function escapeXmlAttribute(input: string): string {
  return escapeXmlText(input).replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function readXmlAttribute(attributes: string, name: string): string | undefined {
  return new RegExp(`(?:^|\\s)${escapeRegExp(name)}\\s*=\\s*(["'])(.*?)\\1`).exec(attributes)?.[2]
}
