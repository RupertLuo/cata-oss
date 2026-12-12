import {
  parseCataChartType,
  type CataChartAxisOptions,
  type CataChartBorder,
  type CataChartDataLabel,
  type CataChartOptions,
  type CataChartSeriesOptions,
  type CataChartTextStyle,
  type CataChartTrendline,
  type CataChartTypeName,
} from '../domain/cata-chart-types'
import type { CataChartSourceState } from '../domain/chart-visual'

export interface CataChartBuildSeries {
  readonly name: string
  readonly categories: readonly string[]
  readonly values: readonly number[]
  readonly valuesRef?: string | undefined
  readonly categoriesRef?: string | undefined
  readonly color?: string | undefined
  readonly bubbleSizes?: readonly number[] | undefined
  readonly bubbleSizeRef?: string | undefined
}

export interface CataChartBuild {
  readonly type: CataChartTypeName
  readonly title: string
  readonly series: readonly CataChartBuildSeries[]
  readonly options?: CataChartOptions | undefined
  readonly source?: CataChartSourceState | undefined
}

function xmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function xmlAttribute(value: string): string {
  return xmlText(value).replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function color(value: string, context: string): string {
  const match = /^#?(?:[0-9A-Fa-f]{2})?([0-9A-Fa-f]{6})$/.exec(value)
  if (match?.[1] === undefined) throw new Error(`${context} must be an RGB or ARGB hex color.`)
  return match[1].toUpperCase()
}

function points(values: readonly string[]): string {
  return (
    `<c:ptCount val="${values.length}"/>` +
    values
      .map((value, index) => `<c:pt idx="${index}"><c:v>${xmlText(value)}</c:v></c:pt>`)
      .join('')
  )
}

function stringData(values: readonly string[], source: string | undefined): string {
  const cache = `<c:strCache>${points(values)}</c:strCache>`
  return source === undefined
    ? `<c:strLit>${points(values)}</c:strLit>`
    : `<c:strRef><c:f>${xmlText(source)}</c:f>${cache}</c:strRef>`
}

function numberData(values: readonly number[], source: string | undefined): string {
  if (values.some((value) => !Number.isFinite(value))) throw new Error('Chart cache is not finite.')
  const cache = `<c:numCache><c:formatCode>General</c:formatCode>${points(values.map(String))}</c:numCache>`
  return source === undefined
    ? `<c:numLit><c:formatCode>General</c:formatCode>${points(values.map(String))}</c:numLit>`
    : `<c:numRef><c:f>${xmlText(source)}</c:f>${cache}</c:numRef>`
}

function solidFill(value: string, context: string): string {
  return `<a:solidFill><a:srgbClr val="${color(value, context)}"/></a:solidFill>`
}

function shapeProperties(
  fill: string | undefined,
  border: CataChartBorder | undefined,
  context: string,
): string {
  if (fill === undefined && border === undefined) return ''
  const line =
    border === undefined
      ? ''
      : `<a:ln${border.width === undefined ? '' : ` w="${Math.round(border.width * 12_700)}"`}>` +
        (border.color === undefined
          ? '<a:noFill/>'
          : solidFill(border.color, `${context} border`)) +
        '</a:ln>'
  return `<c:spPr>${fill === undefined ? '' : solidFill(fill, `${context} fill`)}${line}</c:spPr>`
}

function textProperties(style: CataChartTextStyle | undefined): string {
  if (style === undefined) return ''
  const attributes =
    (style.bold === undefined ? '' : ` b="${style.bold ? 1 : 0}"`) +
    (style.italic === undefined ? '' : ` i="${style.italic ? 1 : 0}"`) +
    (style.fontSize === undefined ? '' : ` sz="${Math.round(style.fontSize * 100)}"`)
  const fill = style.color === undefined ? '' : solidFill(style.color, 'text color')
  const latin =
    style.fontFamily === undefined
      ? ''
      : `<a:latin typeface="${xmlAttribute(style.fontFamily)}"/><a:ea typeface="${xmlAttribute(style.fontFamily)}"/>`
  return `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr${attributes}>${fill}${latin}</a:defRPr></a:pPr><a:endParaRPr/></a:p></c:txPr>`
}

function seriesOptionsXml(option: CataChartSeriesOptions | undefined, markerXml = ''): string {
  const fill = option?.color === undefined ? '' : solidFill(option.color, 'series color')
  const pointsXml = (option?.dataPoints ?? [])
    .map((point) => {
      if (!Number.isSafeInteger(point.index) || point.index < 0) {
        throw new Error('Chart data point index must be a non-negative safe integer.')
      }
      return `<c:dPt><c:idx val="${point.index}"/><c:spPr>${solidFill(point.color, 'data point color')}</c:spPr></c:dPt>`
    })
    .join('')
  const labels = dataLabelsXml(option?.dataLabel)
  const trendlines = (option?.trendlines ?? []).map(trendlineXml).join('')
  return `${fill === '' ? '' : `<c:spPr>${fill}</c:spPr>`}${markerXml}${pointsXml}${labels}${trendlines}`
}

function trendlineXml(trendline: CataChartTrendline): string {
  const aliases: Record<string, string> = {
    exp: 'exp',
    exponential: 'exp',
    linear: 'linear',
    log: 'log',
    logarithmic: 'log',
    movingaverage: 'movingAvg',
    movingavg: 'movingAvg',
    poly: 'poly',
    polynomial: 'poly',
    power: 'power',
  }
  const type = aliases[trendline.type.replace(/[_\s-]/g, '').toLocaleLowerCase()]
  if (type === undefined) throw new Error(`Unsupported trendline type: ${trendline.type}`)
  const line =
    trendline.lineColor === undefined && trendline.lineWidth === undefined
      ? ''
      : '<c:spPr><a:ln' +
        (trendline.lineWidth === undefined
          ? ''
          : ` w="${Math.round(trendline.lineWidth * 12_700)}"`) +
        '>' +
        (trendline.lineColor === undefined
          ? '<a:noFill/>'
          : solidFill(trendline.lineColor, 'trendline color')) +
        '</a:ln></c:spPr>'
  return (
    '<c:trendline>' +
    line +
    `<c:trendlineType val="${type}"/>` +
    (trendline.name === undefined ? '' : `<c:name>${xmlText(trendline.name)}</c:name>`) +
    (trendline.order === undefined ? '' : `<c:order val="${trendline.order}"/>`) +
    (trendline.period === undefined ? '' : `<c:period val="${trendline.period}"/>`) +
    (trendline.forward === undefined ? '' : `<c:forward val="${trendline.forward}"/>`) +
    (trendline.backward === undefined ? '' : `<c:backward val="${trendline.backward}"/>`) +
    (trendline.intercept === undefined ? '' : `<c:intercept val="${trendline.intercept}"/>`) +
    (trendline.dispRSqr === undefined ? '' : `<c:dispRSqr val="${trendline.dispRSqr ? 1 : 0}"/>`) +
    (trendline.dispEq === undefined ? '' : `<c:dispEq val="${trendline.dispEq ? 1 : 0}"/>`) +
    '</c:trendline>'
  )
}

function standardSeries(
  series: CataChartBuildSeries,
  index: number,
  option: CataChartSeriesOptions | undefined,
  marker: boolean,
): string {
  return (
    '<c:ser>' +
    `<c:idx val="${index}"/><c:order val="${index}"/>` +
    `<c:tx><c:v>${xmlText(series.name)}</c:v></c:tx>` +
    seriesOptionsXml(
      { ...option, color: option?.color ?? series.color },
      marker ? '<c:marker><c:symbol val="circle"/></c:marker>' : '',
    ) +
    `<c:cat>${stringData(series.categories, series.categoriesRef)}</c:cat>` +
    `<c:val>${numberData(series.values, series.valuesRef)}</c:val>` +
    '</c:ser>'
  )
}

function xySeries(
  series: CataChartBuildSeries,
  index: number,
  option: CataChartSeriesOptions | undefined,
  marker: boolean,
  smooth: boolean | undefined,
  bubble: boolean,
): string {
  const xValues = series.categories.map((value, point) => {
    const numeric = Number(value)
    if (!Number.isFinite(numeric)) throw new Error(`Scatter X cache point ${point} is not numeric.`)
    return numeric
  })
  if (
    bubble &&
    (series.bubbleSizes === undefined || series.bubbleSizes.length !== series.values.length)
  ) {
    throw new Error('Bubble chart series requires one bubble size per Y value.')
  }
  return (
    '<c:ser>' +
    `<c:idx val="${index}"/><c:order val="${index}"/>` +
    `<c:tx><c:v>${xmlText(series.name)}</c:v></c:tx>` +
    seriesOptionsXml(
      { ...option, color: option?.color ?? series.color },
      bubble
        ? ''
        : marker
          ? '<c:marker><c:symbol val="circle"/></c:marker>'
          : '<c:marker><c:symbol val="none"/></c:marker>',
    ) +
    (smooth === undefined ? '' : `<c:smooth val="${smooth ? 1 : 0}"/>`) +
    `<c:xVal>${numberData(xValues, series.categoriesRef)}</c:xVal>` +
    `<c:yVal>${numberData(series.values, series.valuesRef)}</c:yVal>` +
    (bubble
      ? `<c:bubbleSize>${numberData(series.bubbleSizes!, series.bubbleSizeRef)}</c:bubbleSize>`
      : '') +
    '</c:ser>'
  )
}

const LABEL_POSITIONS: Record<string, string> = {
  center: 'ctr',
  insideend: 'inEnd',
  outsideend: 'outEnd',
  insidebase: 'inBase',
  bestfit: 'bestFit',
  above: 't',
  below: 'b',
  left: 'l',
  right: 'r',
  top: 't',
  bottom: 'b',
}

function dataLabelsXml(option: CataChartDataLabel | undefined): string {
  if (option?.visible !== true) return ''
  const normalizedPosition = option.position?.replace(/[_\s-]/g, '').toLocaleLowerCase()
  const position =
    normalizedPosition === undefined
      ? undefined
      : (LABEL_POSITIONS[normalizedPosition] ?? 'bestFit')
  return (
    '<c:dLbls>' +
    (option.numberFormat === undefined
      ? ''
      : `<c:numFmt formatCode="${xmlAttribute(option.numberFormat)}" sourceLinked="0"/>`) +
    (position === undefined ? '' : `<c:dLblPos val="${position}"/>`) +
    `<c:showVal val="${option.showValue === true ? 1 : 0}"/>` +
    `<c:showCatName val="${option.showCategoryName === true ? 1 : 0}"/>` +
    `<c:showSerName val="${option.showSeriesName === true ? 1 : 0}"/>` +
    `<c:showPercent val="${option.showPercentage === true ? 1 : 0}"/>` +
    `<c:showLeaderLines val="${option.showLeaderLine === true ? 1 : 0}"/>` +
    (option.separator === undefined
      ? ''
      : `<c:separator>${xmlText(option.separator)}</c:separator>`) +
    textProperties(option.textStyle) +
    '</c:dLbls>'
  )
}

function richTitle(
  text: string,
  overlay = false,
  style: CataChartTextStyle | undefined = undefined,
): string {
  return (
    '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r>' +
    `<a:t>${xmlText(text)}</a:t>` +
    `</a:r></a:p></c:rich></c:tx><c:overlay val="${overlay ? 1 : 0}"/>${textProperties(style)}</c:title>`
  )
}

function normalizedAxisToken(
  value: string | undefined,
  kind: 'label' | 'tick',
): string | undefined {
  if (value === undefined) return undefined
  const key = value.replace(/[_\s-]/g, '').toLocaleLowerCase()
  const labels: Record<string, string> = {
    nexttoaxis: 'nextTo',
    high: 'high',
    low: 'low',
    none: 'none',
  }
  const ticks: Record<string, string> = {
    none: 'none',
    cross: 'cross',
    inside: 'in',
    in: 'in',
    outside: 'out',
    out: 'out',
  }
  return (kind === 'label' ? labels : ticks)[key] ?? 'none'
}

function axis(
  kind: 'cat' | 'val',
  id: number,
  crossId: number,
  position: 'b' | 'l' | 'r',
  options: CataChartAxisOptions | undefined,
): string {
  const scale = options?.scale
  if (scale?.min !== undefined && scale.max !== undefined && scale.min >= scale.max) {
    throw new Error('Chart axis minimum must be less than maximum.')
  }
  const orientation =
    scale?.orientation?.replace(/[_\s-]/g, '').toLocaleLowerCase() === 'maxmin'
      ? 'maxMin'
      : 'minMax'
  const labelPosition = normalizedAxisToken(options?.labelPosition, 'label')
  const majorTickMark = normalizedAxisToken(options?.majorTickMark, 'tick')
  const minorTickMark = normalizedAxisToken(options?.minorTickMark, 'tick')
  return (
    `<c:${kind}Ax><c:axId val="${id}"/>` +
    `<c:scaling><c:orientation val="${orientation}"/>` +
    (scale?.max === undefined ? '' : `<c:max val="${scale.max}"/>`) +
    (scale?.min === undefined ? '' : `<c:min val="${scale.min}"/>`) +
    '</c:scaling>' +
    `<c:delete val="${options?.visible === false ? 1 : 0}"/><c:axPos val="${position}"/>` +
    (options?.gridlines === true ? '<c:majorGridlines/>' : '') +
    (options?.minorGridlines === true ? '<c:minorGridlines/>' : '') +
    (options?.title?.text === undefined
      ? ''
      : richTitle(options.title.text, false, options.title.textStyle)) +
    (options?.numberFormat === undefined
      ? ''
      : `<c:numFmt formatCode="${xmlAttribute(options.numberFormat)}" sourceLinked="0"/>`) +
    (options?.majorUnit === undefined ? '' : `<c:majorUnit val="${options.majorUnit}"/>`) +
    (options?.minorUnit === undefined ? '' : `<c:minorUnit val="${options.minorUnit}"/>`) +
    (labelPosition === undefined ? '' : `<c:tickLblPos val="${labelPosition}"/>`) +
    (majorTickMark === undefined ? '' : `<c:majorTickMark val="${majorTickMark}"/>`) +
    (minorTickMark === undefined ? '' : `<c:minorTickMark val="${minorTickMark}"/>`) +
    textProperties(options?.textStyle) +
    `<c:crossAx val="${crossId}"/></c:${kind}Ax>`
  )
}

function axes(options: CataChartOptions | undefined, secondary = false): string {
  const primary =
    axis('cat', 100_000_001, 100_000_002, 'b', options?.xAxis) +
    axis('val', 100_000_002, 100_000_001, 'l', options?.yAxis)
  return secondary
    ? primary +
        axis('cat', 100_000_003, 100_000_004, 'b', { visible: false }) +
        axis('val', 100_000_004, 100_000_003, 'r', options?.secondaryYAxis)
    : primary
}

function axisIds(secondary = false): string {
  return secondary
    ? '<c:axId val="100000003"/><c:axId val="100000004"/>'
    : '<c:axId val="100000001"/><c:axId val="100000002"/>'
}

function buildPlot(build: CataChartBuild): { plot: string; axes: string } {
  const descriptor = parseCataChartType(build.type)
  const options = build.options
  if (descriptor.singleSeries === true && build.series.length !== 1) {
    throw new Error(`${build.type} requires a single series.`)
  }
  if (
    descriptor.stockSeriesCount !== undefined &&
    build.series.length !== descriptor.stockSeriesCount
  ) {
    throw new Error(`${build.type} requires ${descriptor.stockSeriesCount} series.`)
  }
  if (descriptor.family === 'combo' && build.series.length < 2) {
    throw new Error(`${build.type} requires at least 2 series.`)
  }
  const labels = dataLabelsXml(options?.dataLabel)
  const series = (marker = descriptor.markers === true) =>
    build.series
      .map((entry, index) => standardSeries(entry, index, options?.series?.[index], marker))
      .join('')
  if (descriptor.family === 'wordCloud') {
    return {
      plot:
        '<c:extLst><c:ext uri="urn:cata:cata:word-cloud">' +
        `<cata:wordCloud>${build.series
          .map(
            (entry) =>
              `<cata:series name="${xmlAttribute(entry.name)}" categories="${xmlAttribute(JSON.stringify(entry.categories))}" values="${xmlAttribute(JSON.stringify(entry.values))}"/>`,
          )
          .join('')}</cata:wordCloud></c:ext></c:extLst>`,
      axes: '',
    }
  }
  if (descriptor.family === 'pie' || descriptor.family === 'doughnut') {
    const plotName =
      descriptor.family === 'doughnut'
        ? 'doughnutChart'
        : descriptor.split !== undefined
          ? 'ofPieChart'
          : descriptor.dimension === '3d'
            ? 'pie3DChart'
            : 'pieChart'
    return {
      plot:
        `<c:${plotName}>` +
        (descriptor.split === undefined ? '' : `<c:ofPieType val="${descriptor.split}"/>`) +
        '<c:varyColors val="1"/>' +
        series(false) +
        labels +
        (descriptor.family === 'doughnut' ? '<c:holeSize val="50"/>' : '') +
        `</c:${plotName}>`,
      axes: '',
    }
  }
  if (descriptor.family === 'scatter' || descriptor.family === 'bubble') {
    const entries = build.series
      .map((entry, index) =>
        xySeries(
          entry,
          index,
          options?.series?.[index],
          descriptor.markers === true || descriptor.name === 'scatter',
          descriptor.smooth,
          descriptor.family === 'bubble',
        ),
      )
      .join('')
    if (descriptor.family === 'bubble') {
      return {
        plot: `<c:bubbleChart><c:varyColors val="0"/>${entries}${labels}${axisIds()}</c:bubbleChart>`,
        axes: axes(options),
      }
    }
    const style =
      descriptor.smooth === true ? 'smooth' : descriptor.markers === true ? 'lineMarker' : 'line'
    return {
      plot: `<c:scatterChart><c:scatterStyle val="${style}"/>${entries}${labels}${axisIds()}</c:scatterChart>`,
      axes: axes(options),
    }
  }
  if (descriptor.family === 'combo') {
    const barSeries = standardSeries(build.series[0]!, 0, options?.series?.[0], false)
    const lineSeries = build.series
      .slice(1)
      .map((entry, index) => standardSeries(entry, index + 1, options?.series?.[index + 1], true))
      .join('')
    const secondary = descriptor.secondaryAxis === true
    return {
      plot:
        `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${barSeries}${axisIds()}</c:barChart>` +
        `<c:lineChart><c:grouping val="standard"/>${lineSeries}<c:marker val="1"/>${axisIds(secondary)}</c:lineChart>`,
      axes: axes(options, secondary),
    }
  }
  if (descriptor.family === 'stock') {
    return {
      plot: `<c:stockChart>${series(false)}<c:hiLowLines/>${axisIds()}</c:stockChart>`,
      axes: axes(options),
    }
  }
  const plotName =
    descriptor.family === 'bar'
      ? descriptor.dimension === '3d'
        ? 'bar3DChart'
        : 'barChart'
      : descriptor.family === 'line'
        ? descriptor.dimension === '3d'
          ? 'line3DChart'
          : 'lineChart'
        : descriptor.family === 'area'
          ? descriptor.dimension === '3d'
            ? 'area3DChart'
            : 'areaChart'
          : 'radarChart'
  const properties =
    descriptor.family === 'bar'
      ? `<c:barDir val="${descriptor.barDirection === 'bar' ? 'bar' : 'col'}"/><c:grouping val="${descriptor.grouping}"/>`
      : descriptor.family === 'line' || descriptor.family === 'area'
        ? `<c:grouping val="${descriptor.grouping}"/>`
        : `<c:radarStyle val="${descriptor.filled === true ? 'filled' : descriptor.markers === true ? 'marker' : 'standard'}"/>`
  return {
    plot:
      `<c:${plotName}>${properties}<c:varyColors val="0"/>${series()}${labels}` +
      (descriptor.markers === true ? '<c:marker val="1"/>' : '') +
      `${axisIds()}</c:${plotName}>`,
    axes: axes(options),
  }
}

function legendXml(options: CataChartOptions | undefined): string {
  const legend = options?.legend
  if (legend?.visible === false) return ''
  if (legend === undefined) return ''
  const positions: Record<string, string> = { right: 'r', bottom: 'b', top: 't', left: 'l' }
  const key = legend.position?.toLocaleLowerCase() ?? 'right'
  const position = positions[key]
  if (position === undefined) throw new Error(`Unsupported legend position: ${legend.position}`)
  return `<c:legend><c:legendPos val="${position}"/><c:overlay val="${legend.overlay === true ? 1 : 0}"/>${textProperties(legend.textStyle)}</c:legend>`
}

export function buildCataChartXml(build: CataChartBuild): string {
  const descriptor = parseCataChartType(build.type)
  if (build.series.length === 0) throw new Error('Chart requires at least one series.')
  const titleOption = build.options?.title
  const titleVisible = titleOption?.visible !== false
  const titleText = titleOption?.text ?? build.title
  const style = build.options?.chartSpace?.style
  if (style !== undefined && (!Number.isSafeInteger(style) || style < 1 || style > 48)) {
    throw new Error('Chart style must be an integer from 1 through 48.')
  }
  const chartProperties = shapeProperties(
    build.options?.chartSpace?.fill,
    build.options?.chartSpace?.border,
    'chart space',
  )
  const plotProperties = shapeProperties(
    build.options?.plotArea?.fill,
    build.options?.plotArea?.border,
    'plot area',
  )
  const { plot, axes: axesXml } = buildPlot(build)
  const stateExtension =
    build.source === undefined
      ? ''
      : '<c:extLst><c:ext uri="urn:cata:cata:chart-state">' +
        `<cata:state>${xmlText(
          JSON.stringify({
            type: descriptor.name,
            source: build.source,
            ...(build.options === undefined ? {} : { options: build.options }),
          }),
        )}</cata:state></c:ext></c:extLst>`
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"' +
    ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
    ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
    ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"' +
    ' xmlns:cata="urn:cata:cata:chart"' +
    ' mc:Ignorable="cata"' +
    ` cata:type="${xmlAttribute(descriptor.name)}">` +
    (build.options?.chartSpace?.roundedCorners === undefined
      ? ''
      : `<c:roundedCorners val="${build.options.chartSpace.roundedCorners ? 1 : 0}"/>`) +
    (style === undefined ? '' : `<c:style val="${style}"/>`) +
    '<c:chart>' +
    (titleVisible
      ? richTitle(titleText, titleOption?.overlay === true, titleOption?.textStyle)
      : '') +
    `<c:autoTitleDeleted val="${titleVisible ? 0 : 1}"/>` +
    `<c:plotArea><c:layout/>${plot}${axesXml}${plotProperties}</c:plotArea>` +
    legendXml(build.options) +
    '<c:plotVisOnly val="1"/>' +
    '</c:chart>' +
    chartProperties +
    stateExtension +
    '</c:chartSpace>'
  )
}
