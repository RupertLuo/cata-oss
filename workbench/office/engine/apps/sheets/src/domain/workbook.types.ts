import type {
  BorderPatch,
  CellFormatPatch,
  LayoutOperation,
  StructuralOperation,
} from './workbook-dsl'
import type { SheetVisual } from './chart-visual'

export type CellScalar = string | number | boolean | null

export interface CellState {
  readonly value: CellScalar
  readonly formula?: string | undefined
  /** Last calculated OOXML value, retained only to reproduce a formula cell's visible text. */
  readonly formulaCachedValue?: CellScalar | undefined
}

/** resolved per-cell formatting; unlike CellFormatPatch, never holds nulls */
export interface CellFormatState {
  readonly bold?: boolean | undefined
  readonly italic?: boolean | undefined
  readonly underline?: boolean | undefined
  readonly underlineStyle?: 'single' | 'double' | undefined
  readonly strikethrough?: boolean | undefined
  readonly fontFamily?: string | undefined
  readonly fontSize?: number | undefined
  readonly fontColor?: string | undefined
  readonly fillColor?: string | undefined
  readonly numberFormat?: string | undefined
  readonly horizontalAlign?:
    | 'general'
    | 'left'
    | 'center'
    | 'right'
    | 'fill'
    | 'justify'
    | 'center_continuous'
    | 'distributed'
    | undefined
  readonly verticalAlign?: 'top' | 'center' | 'bottom' | 'justify' | 'distributed' | undefined
  readonly wrapText?: boolean | undefined
  readonly textRotation?: number | 'vertical' | undefined
  readonly indent?: number | undefined
  /** legacy demo-format patch; canonical resolved edges live in WorksheetState.cellBorders */
  readonly border?: BorderPatch | undefined
  /** native style identity is persistence-only and never part of a public tool result */
  readonly persistence?:
    | {
        readonly xfIndex?: number | undefined
        readonly inherited?: 'row' | 'column' | undefined
        readonly opaque?: boolean
      }
    | undefined
}

export type CellBorderLineStyle =
  'thin' | 'medium' | 'dashed' | 'dotted' | 'thick' | 'double' | 'hair'

export interface CellBorderEdgeState {
  readonly style: CellBorderLineStyle
  /** normalized ARGB */
  readonly color: string
}

export interface CellBorderState {
  readonly top?: CellBorderEdgeState | undefined
  readonly bottom?: CellBorderEdgeState | undefined
  readonly left?: CellBorderEdgeState | undefined
  readonly right?: CellBorderEdgeState | undefined
  readonly persistence?: { readonly opaque?: boolean | undefined } | undefined
}

export interface InheritedCellFormatState {
  readonly style: CellFormatState
  readonly border?: CellBorderState | undefined
}

export interface SheetFormatInheritanceState {
  /** zero-based row indexes encoded as decimal keys */
  readonly rows?: Readonly<Record<string, InheritedCellFormatState>> | undefined
  /** zero-based inclusive column ranges, in worksheet declaration order */
  readonly columns?:
    | readonly (InheritedCellFormatState & {
        readonly startColumn: number
        readonly endColumn: number
      })[]
    | undefined
}

export interface SheetHyperlinkState {
  readonly id: string
  readonly target: string
  readonly display?: string | undefined
  readonly tooltip?: string | undefined
  readonly location?: string | undefined
  readonly persistence?: { readonly relationshipId?: string | undefined } | undefined
}

export interface SheetRangeState {
  readonly startRow: number
  readonly startColumn: number
  readonly endRow: number
  readonly endColumn: number
}

export interface SheetConditionalFormatStyleState {
  readonly fontColor?: string | undefined
  readonly backgroundColor?: string | undefined
  readonly bold?: true | undefined
  readonly italic?: true | undefined
  readonly underline?: true | undefined
  readonly strikethrough?: true | undefined
}

export type SheetConditionalFormatRuleState =
  | {
      readonly type: 'CF_CELL_IS'
      readonly cellIs: {
        readonly operator:
          | 'greaterThan'
          | 'lessThan'
          | 'greaterThanOrEqual'
          | 'lessThanOrEqual'
          | 'equal'
          | 'notEqual'
          | 'between'
          | 'notBetween'
        readonly formulas: readonly string[]
      }
      readonly style: SheetConditionalFormatStyleState
    }
  | {
      readonly type: 'CF_UNIQUE_VALUES' | 'CF_DUPLICATE_VALUES'
      readonly style: SheetConditionalFormatStyleState
    }
  | {
      readonly type: 'CF_TOP10'
      readonly top10: { readonly rank: number; readonly bottom: boolean; readonly percent: boolean }
      readonly style: SheetConditionalFormatStyleState
    }
  | {
      readonly type: 'CF_ABOVE_AVERAGE'
      readonly aboveAverage: {
        readonly aboveAverage: boolean
        readonly equalAverage: boolean
        readonly standardDeviation: number
      }
      readonly style: SheetConditionalFormatStyleState
    }

export interface SheetConditionalFormatState {
  readonly id: string
  readonly ranges: readonly SheetRangeState[]
  readonly rule: SheetConditionalFormatRuleState
  readonly persistence?: { readonly opaque?: boolean | undefined } | undefined
}

export interface SheetFilterColumnState {
  readonly column: number
  readonly visibleValues: readonly string[]
}

export interface SheetAutoFilterState {
  readonly id: string
  readonly range: SheetRangeState
  readonly headerRange: SheetRangeState
  readonly columns: readonly SheetFilterColumnState[]
  readonly manualHiddenRows: readonly number[]
  readonly filterHiddenRows: readonly number[]
  readonly persistence?:
    | {
        readonly opaqueHiddenRowOwnership?: boolean | undefined
        readonly metadataBackedOpaque?: true | undefined
      }
    | undefined
}

export type SheetDataValidationType =
  'LIST' | 'WHOLE' | 'DECIMAL' | 'DATE' | 'TIME' | 'TEXT_LENGTH' | 'NONE'

export type SheetDataValidationOperator =
  | 'between'
  | 'not_between'
  | 'equal'
  | 'not_equal'
  | 'greater_than'
  | 'less_than'
  | 'greater_than_or_equal'
  | 'less_than_or_equal'

export interface SheetDataValidationOptionState {
  readonly id: string
  readonly text: string
  readonly backgroundColor?: string | undefined
  readonly textColor?: string | undefined
}

export interface SheetDataValidationRangeTargetState {
  readonly mode: 'range'
  readonly ranges: readonly {
    readonly sheetId: string
    readonly bounds: SheetRangeState
  }[]
}

export interface SheetDataValidationColumnTargetState {
  readonly mode: 'column'
  readonly sheetId: string
  readonly columns: readonly {
    readonly startColumn: number
    readonly endColumn: number
  }[]
  readonly ignoreRows: number
  /** Column validations apply to rows inserted after the command. */
  readonly inheritNewRows: true
}

export type SheetDataValidationTargetState =
  SheetDataValidationRangeTargetState | SheetDataValidationColumnTargetState

export interface SheetDataValidationState {
  readonly id: string
  readonly type: SheetDataValidationType
  readonly target: SheetDataValidationTargetState
  readonly operator?: SheetDataValidationOperator | undefined
  readonly formula1?: string | undefined
  readonly formula2?: string | undefined
  /** Distinguishes an inline LIST literal from an OOXML range/formula reference. */
  readonly listFormulaKind?: 'literal' | 'reference' | undefined
  readonly selectOptions?: readonly SheetDataValidationOptionState[] | undefined
  readonly persistence?: { readonly opaque?: boolean | undefined } | undefined
}

export interface SheetFreezeState {
  readonly rows: number
  readonly columns: number
  readonly persistence?: { readonly opaque?: boolean | undefined } | undefined
}

export interface SheetImageState {
  readonly id: string
  readonly resourceId: string
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/gif'
  readonly anchor: {
    readonly row: number
    readonly column: number
    readonly rowOffsetEmu?: number | undefined
    readonly columnOffsetEmu?: number | undefined
  }
  readonly width: number
  readonly height: number
  readonly persistence?: { readonly relationshipId?: string | undefined } | undefined
}

export interface SheetImageResourceState {
  readonly id: string
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/gif'
  readonly byteLength: number
}

export type SheetPivotSummarizeFunction =
  | 'SUM'
  | 'COUNT'
  | 'COUNTA'
  | 'AVERAGE'
  | 'MAX'
  | 'MIN'
  | 'PRODUCT'
  | 'COUNTNUMS'
  | 'STDEV'
  | 'STDEVP'
  | 'VAR'
  | 'VARP'

export interface SheetPivotTableState {
  /** Caller-owned Cata identity; unique across the workbook. */
  readonly id: string
  readonly name: string
  readonly sourceSheetId: string
  readonly sourceRange: SheetRangeState
  readonly anchorRow: number
  readonly anchorColumn: number
  readonly rowGroups: readonly { readonly sourceDataColumn: number }[]
  readonly columnGroups: readonly { readonly sourceDataColumn: number }[]
  readonly pivotValues: readonly {
    readonly sourceDataColumn: number
    readonly summarizeFunction: SheetPivotSummarizeFunction
  }[]
  readonly filters: readonly {
    readonly sourceDataColumn: number
    readonly visibleValues?: readonly string[] | undefined
  }[]
  readonly calculatedValues: readonly {
    readonly name: string
    readonly formula: string
  }[]
  readonly outputRange?: SheetRangeState | undefined
  readonly persistence?:
    | {
        readonly pivotTablePath?: string | undefined
        readonly cacheDefinitionPath?: string | undefined
        readonly opaque?: true | undefined
      }
    | undefined
}

export interface WorksheetState {
  readonly id: string
  readonly name: string
  /** worksheet tab visibility; absent means visible */
  readonly hidden?: boolean | undefined
  readonly cells: Readonly<Record<string, CellState>>
  /** demo-mode formatting, keyed by address; absent means "no explicit format" */
  readonly styles?: Readonly<Record<string, CellFormatState>> | undefined
  /** resolved border edges keyed by cell address */
  readonly cellBorders?: Readonly<Record<string, CellBorderState>> | undefined
  /** bounded row/column xf metadata used to resolve addressed blank cells */
  readonly formatInheritance?: SheetFormatInheritanceState | undefined
  /** canonical hyperlinks keyed by cell address */
  readonly hyperlinks?: Readonly<Record<string, SheetHyperlinkState>> | undefined
  /** at most one standard auto-filter per worksheet */
  readonly autoFilter?: SheetAutoFilterState | undefined
  readonly conditionalFormats?: readonly SheetConditionalFormatState[] | undefined
  /** Unsupported native/x14 rules exist and must remain byte-preserved. */
  readonly conditionalFormatPersistence?: { readonly opaque: true } | undefined
  readonly dataValidations?: readonly SheetDataValidationState[] | undefined
  readonly freeze?: SheetFreezeState | undefined
  readonly images?: readonly SheetImageState[] | undefined
  /** Canonical Cata/native PivotTable definitions hosted on this sheet. */
  readonly pivotTables?: readonly SheetPivotTableState[] | undefined
  /** demo-mode merged ranges ("B2:D2"), replayed on rebuild */
  readonly merges?: readonly string[] | undefined
  /** demo-mode row heights in points, keyed by 1-based row number */
  readonly rowHeights?: Readonly<Record<string, number>> | undefined
  /** demo-mode column widths in px, keyed by column label */
  readonly colWidths?: Readonly<Record<string, number>> | undefined
  /** hidden rows keyed by 1-based row number */
  readonly hiddenRows?: Readonly<Record<string, boolean>> | undefined
  /** hidden columns keyed by column label */
  readonly hiddenColumns?: Readonly<Record<string, boolean>> | undefined
  /** demo-mode charts added by AI add_chart, replayed on rebuild */
  readonly visuals?: readonly SheetVisual[] | undefined
}

export interface WorkbookSnapshot {
  readonly revision: number
  /** headless equivalent of the renderer's active worksheet */
  readonly activeSheetId?: string | undefined
  /** last client selection replicated into the headless kernel */
  readonly selection?:
    | {
        readonly ranges: readonly string[]
        readonly drawingIds: readonly string[]
      }
    | undefined
  readonly sheets: readonly WorksheetState[]
  /** bounded session resource metadata; image bytes live outside revision snapshots */
  readonly imageResources?: Readonly<Record<string, SheetImageResourceState>> | undefined
}

export interface CellChange {
  readonly sheetId: string
  readonly address: string
  readonly before: CellState
  readonly after: CellState
}

export interface SheetRename {
  readonly sheetId: string
  readonly before: string
  readonly after: string
}

export interface StructuralChange {
  readonly op: StructuralOperation | LayoutOperation
  readonly label: string
}

export interface FormatChange {
  readonly sheetId: string
  readonly range: string
  readonly format: CellFormatPatch
  readonly label: string
}

export interface ChangePlan {
  readonly transactionId: string
  readonly baseRevision: number
  readonly cellChanges: readonly CellChange[]
  readonly sheetRenames: readonly SheetRename[]
  readonly structuralChanges: readonly StructuralChange[]
  readonly formatChanges: readonly FormatChange[]
  readonly warnings: readonly string[]
}

/** result of applying a proposed plan to the live workbook */
export interface ApplyOutcome {
  readonly ok: boolean
  readonly reason?: string
}

export interface CommitReceipt {
  readonly transactionId: string
  readonly previousRevision: number
  readonly revision: number
}

export interface WorkbookAdapter {
  getSnapshot(): WorkbookSnapshot
  plan(input: unknown): ChangePlan
  apply(plan: ChangePlan): CommitReceipt
  undo(): CommitReceipt
}
