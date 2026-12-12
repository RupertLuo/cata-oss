export const EMU_PER_PIXEL = 9_525

export type CataChartFamily =
  | 'area'
  | 'bar'
  | 'bubble'
  | 'combo'
  | 'doughnut'
  | 'line'
  | 'pie'
  | 'radar'
  | 'scatter'
  | 'stock'
  | 'wordCloud'

export interface CataChartTypeDescriptor {
  readonly name: CataChartTypeName
  readonly id: number
  readonly family: CataChartFamily
  readonly dimension: '2d' | '3d'
  readonly grouping?: 'standard' | 'clustered' | 'stacked' | 'percentStacked'
  readonly barDirection?: 'bar' | 'column'
  readonly markers?: boolean
  readonly smooth?: boolean
  readonly filled?: boolean
  readonly columnsPerSeries?: 2 | 3
  readonly stockSeriesCount?: 3 | 4 | 5
  readonly secondaryAxis?: boolean
  readonly split?: 'bar' | 'pie'
  readonly singleSeries?: boolean
}

interface SupportedChartTypeEntry {
  readonly id: number
  readonly name: CataChartTypeName
  readonly supported: true
  readonly descriptor: CataChartTypeDescriptor
}

interface RejectedChartTypeEntry {
  readonly id: number
  readonly name: CataChartTypeName
  readonly supported: false
}

type ChartTypeEntry = SupportedChartTypeEntry | RejectedChartTypeEntry

export const CATA_CHART_TYPE_NAMES = [
  'area',
  'area3D',
  'line',
  'line3D',
  'highLowCloseStock',
  'radar',
  'scatter',
  'pie',
  'pie3D',
  'doughnut',
  'clusteredBar',
  'clusteredBar3D',
  'clusteredColumn',
  'clusteredColumn3D',
  'pieOfPie',
  'surface',
  'surface3D',
  'bubble',
  'customCombo',
  'boxWhisker',
  'column3D',
  'funnel',
  'paretoLine',
  'regionMap',
  'sunburst',
  'treemap',
  'waterfall',
  'wordCloud',
  'stackedBar',
  'percentStackedBar',
  'stackedBar3D',
  'percentStackedBar3D',
  'stackedColumn',
  'percentStackedColumn',
  'stackedColumn3D',
  'percentStackedColumn3D',
  'stackedLine',
  'percentStackedLine',
  'markerLine',
  'stackedMarkerLine',
  'percentStackedMarkerLine',
  'stackedArea',
  'percentStackedArea',
  'stackedArea3D',
  'percentStackedArea3D',
  'barOfPie',
  'histogram',
  'smoothLineAndMarkerScatter',
  'smoothLineScatter',
  'straightLineAndMarkerScatter',
  'straightLineScatter',
  'bubble3D',
  'openHighLowCloseStock',
  'volumeHighLowCloseStock',
  'volumeOpenHighLowCloseStock',
  'wireframeSurface',
  'wireframeSurface3D',
  'markerRadar',
  'filledRadar',
  'clusteredColumnAndLineCombo',
  'clusteredColumnAndLineOnSecondaryAxisCombo',
  'stackedAreaAndClusteredColumnCombo',
] as const

export type CataChartTypeName = (typeof CATA_CHART_TYPE_NAMES)[number]

function supported(
  id: number,
  name: CataChartTypeName,
  descriptor: Omit<CataChartTypeDescriptor, 'id' | 'name'>,
): SupportedChartTypeEntry {
  return { id, name, supported: true, descriptor: { id, name, ...descriptor } }
}

function rejected(id: number, name: CataChartTypeName): RejectedChartTypeEntry {
  return { id, name, supported: false }
}

export const CATA_CHART_TYPE_ENTRIES: readonly ChartTypeEntry[] = [
  supported(1, 'area', { family: 'area', dimension: '2d', grouping: 'standard' }),
  supported(2, 'area3D', { family: 'area', dimension: '3d', grouping: 'standard' }),
  supported(3, 'line', { family: 'line', dimension: '2d', grouping: 'standard' }),
  supported(4, 'line3D', { family: 'line', dimension: '3d', grouping: 'standard' }),
  supported(5, 'highLowCloseStock', {
    family: 'stock',
    dimension: '2d',
    stockSeriesCount: 3,
  }),
  supported(6, 'radar', { family: 'radar', dimension: '2d' }),
  supported(7, 'scatter', {
    family: 'scatter',
    dimension: '2d',
    columnsPerSeries: 2,
  }),
  supported(8, 'pie', { family: 'pie', dimension: '2d', singleSeries: true }),
  supported(9, 'pie3D', { family: 'pie', dimension: '3d', singleSeries: true }),
  supported(10, 'doughnut', {
    family: 'doughnut',
    dimension: '2d',
    singleSeries: true,
  }),
  supported(11, 'clusteredBar', {
    family: 'bar',
    dimension: '2d',
    grouping: 'clustered',
    barDirection: 'bar',
  }),
  rejected(12, 'clusteredBar3D'),
  supported(13, 'clusteredColumn', {
    family: 'bar',
    dimension: '2d',
    grouping: 'clustered',
    barDirection: 'column',
  }),
  supported(14, 'clusteredColumn3D', {
    family: 'bar',
    dimension: '3d',
    grouping: 'clustered',
    barDirection: 'column',
  }),
  supported(15, 'pieOfPie', {
    family: 'pie',
    dimension: '2d',
    split: 'pie',
    singleSeries: true,
  }),
  rejected(16, 'surface'),
  rejected(17, 'surface3D'),
  supported(18, 'bubble', {
    family: 'bubble',
    dimension: '2d',
    columnsPerSeries: 3,
  }),
  supported(19, 'customCombo', { family: 'combo', dimension: '2d' }),
  rejected(20, 'boxWhisker'),
  rejected(21, 'column3D'),
  rejected(22, 'funnel'),
  rejected(23, 'paretoLine'),
  rejected(24, 'regionMap'),
  rejected(25, 'sunburst'),
  rejected(26, 'treemap'),
  rejected(27, 'waterfall'),
  supported(28, 'wordCloud', { family: 'wordCloud', dimension: '2d' }),
  supported(29, 'stackedBar', {
    family: 'bar',
    dimension: '2d',
    grouping: 'stacked',
    barDirection: 'bar',
  }),
  supported(30, 'percentStackedBar', {
    family: 'bar',
    dimension: '2d',
    grouping: 'percentStacked',
    barDirection: 'bar',
  }),
  rejected(31, 'stackedBar3D'),
  rejected(32, 'percentStackedBar3D'),
  supported(33, 'stackedColumn', {
    family: 'bar',
    dimension: '2d',
    grouping: 'stacked',
    barDirection: 'column',
  }),
  supported(34, 'percentStackedColumn', {
    family: 'bar',
    dimension: '2d',
    grouping: 'percentStacked',
    barDirection: 'column',
  }),
  rejected(35, 'stackedColumn3D'),
  rejected(36, 'percentStackedColumn3D'),
  supported(37, 'stackedLine', {
    family: 'line',
    dimension: '2d',
    grouping: 'stacked',
  }),
  supported(38, 'percentStackedLine', {
    family: 'line',
    dimension: '2d',
    grouping: 'percentStacked',
  }),
  supported(39, 'markerLine', {
    family: 'line',
    dimension: '2d',
    grouping: 'standard',
    markers: true,
  }),
  supported(40, 'stackedMarkerLine', {
    family: 'line',
    dimension: '2d',
    grouping: 'stacked',
    markers: true,
  }),
  supported(41, 'percentStackedMarkerLine', {
    family: 'line',
    dimension: '2d',
    grouping: 'percentStacked',
    markers: true,
  }),
  supported(42, 'stackedArea', {
    family: 'area',
    dimension: '2d',
    grouping: 'stacked',
  }),
  supported(43, 'percentStackedArea', {
    family: 'area',
    dimension: '2d',
    grouping: 'percentStacked',
  }),
  rejected(44, 'stackedArea3D'),
  rejected(45, 'percentStackedArea3D'),
  supported(46, 'barOfPie', {
    family: 'pie',
    dimension: '2d',
    split: 'bar',
    singleSeries: true,
  }),
  rejected(47, 'histogram'),
  supported(48, 'smoothLineAndMarkerScatter', {
    family: 'scatter',
    dimension: '2d',
    columnsPerSeries: 2,
    markers: true,
    smooth: true,
  }),
  supported(49, 'smoothLineScatter', {
    family: 'scatter',
    dimension: '2d',
    columnsPerSeries: 2,
    smooth: true,
  }),
  supported(50, 'straightLineAndMarkerScatter', {
    family: 'scatter',
    dimension: '2d',
    columnsPerSeries: 2,
    markers: true,
    smooth: false,
  }),
  supported(51, 'straightLineScatter', {
    family: 'scatter',
    dimension: '2d',
    columnsPerSeries: 2,
    smooth: false,
  }),
  rejected(52, 'bubble3D'),
  supported(53, 'openHighLowCloseStock', {
    family: 'stock',
    dimension: '2d',
    stockSeriesCount: 4,
  }),
  supported(54, 'volumeHighLowCloseStock', {
    family: 'stock',
    dimension: '2d',
    stockSeriesCount: 4,
  }),
  supported(55, 'volumeOpenHighLowCloseStock', {
    family: 'stock',
    dimension: '2d',
    stockSeriesCount: 5,
  }),
  rejected(56, 'wireframeSurface'),
  rejected(57, 'wireframeSurface3D'),
  supported(58, 'markerRadar', {
    family: 'radar',
    dimension: '2d',
    markers: true,
  }),
  supported(59, 'filledRadar', { family: 'radar', dimension: '2d', filled: true }),
  supported(60, 'clusteredColumnAndLineCombo', {
    family: 'combo',
    dimension: '2d',
    grouping: 'clustered',
    barDirection: 'column',
    secondaryAxis: false,
  }),
  supported(61, 'clusteredColumnAndLineOnSecondaryAxisCombo', {
    family: 'combo',
    dimension: '2d',
    grouping: 'clustered',
    barDirection: 'column',
    secondaryAxis: true,
  }),
  rejected(62, 'stackedAreaAndClusteredColumnCombo'),
]

export const REJECTED_CATA_CHART_TYPES = [
  'clusteredBar3D',
  'surface',
  'surface3D',
  'boxWhisker',
  'column3D',
  'funnel',
  'paretoLine',
  'regionMap',
  'sunburst',
  'treemap',
  'waterfall',
  'stackedBar3D',
  'percentStackedBar3D',
  'stackedColumn3D',
  'percentStackedColumn3D',
  'stackedArea3D',
  'percentStackedArea3D',
  'histogram',
  'bubble3D',
  'wireframeSurface',
  'wireframeSurface3D',
  'stackedAreaAndClusteredColumnCombo',
] as const satisfies readonly CataChartTypeName[]

const byName = new Map(CATA_CHART_TYPE_ENTRIES.map((entry) => [entry.name, entry]))
const byId = new Map(CATA_CHART_TYPE_ENTRIES.map((entry) => [String(entry.id), entry]))

export function parseCataChartType(input: string): CataChartTypeDescriptor {
  const entry = byName.get(input as CataChartTypeName) ?? byId.get(input)
  if (entry === undefined) {
    throw new Error(
      `Unknown chart type: ${input}. Use an exact advertised name; for a standard vertical column chart use clusteredColumn.`,
    )
  }
  if (!entry.supported) throw new Error(`Unsupported chart type: ${entry.name}`)
  return entry.descriptor
}

export function cataChartTypeName(descriptor: CataChartTypeDescriptor): CataChartTypeName {
  const entry = byName.get(descriptor.name)
  const expected = entry?.supported === true ? entry.descriptor : undefined
  const keys = Object.keys(descriptor) as (keyof CataChartTypeDescriptor)[]
  const expectedKeys = Object.keys(expected ?? {})
  if (
    expected === undefined ||
    keys.length !== expectedKeys.length ||
    keys.some((key) => descriptor[key] !== expected[key])
  ) {
    throw new Error('Chart descriptor does not match the Cata type table.')
  }
  return descriptor.name
}

export function pixelsToEmu(pixels: number): number {
  if (!Number.isSafeInteger(pixels) || pixels < 0) {
    throw new Error('Pixel value must be a non-negative safe integer.')
  }
  const emu = pixels * EMU_PER_PIXEL
  if (!Number.isSafeInteger(emu)) throw new Error('Pixel value exceeds the safe OOXML extent.')
  return emu
}

export function emuToPixels(emu: number): number {
  if (!Number.isSafeInteger(emu) || emu < 0) {
    throw new Error('EMU value must be a non-negative safe integer.')
  }
  return Math.round(emu / EMU_PER_PIXEL)
}

export interface CataChartTextStyle {
  readonly bold?: boolean | undefined
  readonly italic?: boolean | undefined
  readonly fontSize?: number | undefined
  readonly fontFamily?: string | undefined
  readonly color?: string | undefined
}

export interface CataChartBorder {
  readonly color?: string | undefined
  readonly width?: number | undefined
}

export interface CataChartDataLabel {
  readonly visible?: boolean | undefined
  readonly showValue?: boolean | undefined
  readonly showPercentage?: boolean | undefined
  readonly showCategoryName?: boolean | undefined
  readonly showSeriesName?: boolean | undefined
  readonly showLeaderLine?: boolean | undefined
  readonly position?: string | undefined
  readonly numberFormat?: string | undefined
  readonly separator?: string | undefined
  readonly textStyle?: CataChartTextStyle | undefined
}

export interface CataChartAxisOptions {
  readonly visible?: boolean | undefined
  readonly labelPosition?: string | undefined
  readonly majorTickMark?: string | undefined
  readonly minorTickMark?: string | undefined
  readonly numberFormat?: string | undefined
  readonly gridlines?: boolean | undefined
  readonly minorGridlines?: boolean | undefined
  readonly scale?:
    | {
        readonly min?: number | undefined
        readonly max?: number | undefined
        readonly orientation?: string | undefined
      }
    | undefined
  readonly majorUnit?: number | undefined
  readonly minorUnit?: number | undefined
  readonly textStyle?: CataChartTextStyle | undefined
  readonly title?:
    | {
        readonly text?: string | undefined
        readonly textStyle?: CataChartTextStyle | undefined
      }
    | undefined
}

export interface CataChartTrendline {
  readonly type: string
  readonly name?: string | undefined
  readonly order?: number | undefined
  readonly period?: number | undefined
  readonly forward?: number | undefined
  readonly backward?: number | undefined
  readonly intercept?: number | undefined
  readonly dispEq?: boolean | undefined
  readonly dispRSqr?: boolean | undefined
  readonly lineColor?: string | undefined
  readonly lineWidth?: number | undefined
}

export interface CataChartSeriesOptions {
  readonly type?: string | undefined
  readonly axis?: string | undefined
  readonly color?: string | undefined
  readonly dataLabel?: CataChartDataLabel | undefined
  readonly trendlines?: readonly CataChartTrendline[] | undefined
  readonly dataPoints?: readonly { readonly index: number; readonly color: string }[] | undefined
}

export interface CataChartOptions {
  readonly chartSpace?:
    | {
        readonly fill?: string | undefined
        readonly border?: CataChartBorder | undefined
        readonly roundedCorners?: boolean | undefined
        readonly style?: number | undefined
      }
    | undefined
  readonly plotArea?:
    | { readonly fill?: string | undefined; readonly border?: CataChartBorder | undefined }
    | undefined
  readonly title?:
    | {
        readonly visible?: boolean | undefined
        readonly text?: string | undefined
        readonly overlay?: boolean | undefined
        readonly textStyle?: CataChartTextStyle | undefined
      }
    | undefined
  readonly legend?:
    | {
        readonly visible?: boolean | undefined
        readonly position?: string | undefined
        readonly overlay?: boolean | undefined
        readonly textStyle?: CataChartTextStyle | undefined
      }
    | undefined
  readonly xAxis?: CataChartAxisOptions | undefined
  readonly yAxis?: CataChartAxisOptions | undefined
  readonly secondaryYAxis?: CataChartAxisOptions | undefined
  readonly dataLabel?: CataChartDataLabel | undefined
  readonly series?: readonly CataChartSeriesOptions[] | undefined
}
