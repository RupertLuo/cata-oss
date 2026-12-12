import { ommlCoordinateLength, type Block, type Run } from '@genoffice/docx-engine'

type FlowTextBlock = Pick<Block, 'runs'>

export function runCoordinateLength(run: Run): number {
  // Four independent 0.0.0.260 protocol probes establish that an
  // atomic hyperlink occupies display UTF-16 + address UTF-16 + 87 GCP units.
  if (run.math !== undefined) return ommlCoordinateLength(run.math.omml)
  return run.link === undefined ? run.text.length : run.text.length + run.link.href.length + 87
}

export function isProtectedAtomicRun(run: Run): boolean {
  return (
    run.math !== undefined ||
    run.ruby !== undefined ||
    run.noteRef !== undefined ||
    run.xeTerm !== undefined ||
    run.refField !== undefined ||
    run.instrField !== undefined ||
    run.fieldInstanceId !== undefined ||
    run.fieldWrapperInstr !== undefined ||
    run.fieldWrapperInstanceId !== undefined ||
    (run.fieldInnerInstrs?.length ?? 0) > 0 ||
    (run.fieldInnerInstanceIds?.length ?? 0) > 0
  )
}

export function flowBlockCoordinateLength(block: FlowTextBlock): number {
  return block.runs?.reduce((total, run) => total + runCoordinateLength(run), 0) ?? 0
}

export function flowCoordinateOffsetToTextOffset(block: FlowTextBlock, offset: number): number {
  let coordinateCursor = 0
  let textCursor = 0
  for (const run of block.runs ?? []) {
    const coordinateEnd = coordinateCursor + runCoordinateLength(run)
    if (offset <= coordinateEnd) {
      if (run.link !== undefined)
        return offset === coordinateCursor ? textCursor : textCursor + run.text.length
      if (run.math !== undefined)
        return offset === coordinateCursor ? textCursor : textCursor + run.text.length
      return textCursor + Math.min(offset - coordinateCursor, run.text.length)
    }
    coordinateCursor = coordinateEnd
    textCursor += run.text.length
  }
  return textCursor
}

export function flowTextOffsetToCoordinateOffset(block: FlowTextBlock, offset: number): number {
  let coordinateCursor = 0
  let textCursor = 0
  for (const run of block.runs ?? []) {
    const textEnd = textCursor + run.text.length
    const coordinateEnd = coordinateCursor + runCoordinateLength(run)
    if (offset <= textEnd) {
      if (run.link !== undefined) return offset === textCursor ? coordinateCursor : coordinateEnd
      if (run.math !== undefined) return offset === textCursor ? coordinateCursor : coordinateEnd
      return coordinateCursor + Math.min(offset - textCursor, run.text.length)
    }
    textCursor = textEnd
    coordinateCursor = coordinateEnd
  }
  return coordinateCursor
}

export interface TextEdit {
  beforeStart: number
  beforeLength: number
  afterStart: number
  afterLength: number
}

const MAX_MYERS_TRACE_CELLS = 1_000_000

function outerTextDiff(before: string, after: string): TextEdit {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  let suffix = 0
  while (
    suffix < before.length - start &&
    suffix < after.length - start &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1
  }
  return {
    beforeStart: start,
    beforeLength: before.length - start - suffix,
    afterStart: start,
    afterLength: after.length - start - suffix,
  }
}

export function boundedTextEdits(
  before: string,
  after: string,
  complexityMessage = 'text diff exceeds supported complexity',
): TextEdit[] {
  if (before === after) return []
  const outer = outerTextDiff(before, after)
  const beforeMiddle = before.slice(outer.beforeStart, outer.beforeStart + outer.beforeLength)
  const afterMiddle = after.slice(outer.afterStart, outer.afterStart + outer.afterLength)
  const maximum = beforeMiddle.length + afterMiddle.length
  const offset = maximum
  const frontier = new Int32Array(maximum * 2 + 3)
  frontier.fill(-1)
  frontier[offset + 1] = 0
  const trace: Int32Array[] = []
  let distance = 0
  search: for (; distance <= maximum; distance += 1) {
    if ((trace.length + 1) * frontier.length > MAX_MYERS_TRACE_CELLS) {
      throw new Error(complexityMessage)
    }
    trace.push(frontier.slice())
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const at = offset + diagonal
      let left =
        diagonal === -distance || (diagonal !== distance && frontier[at - 1] < frontier[at + 1])
          ? frontier[at + 1]
          : frontier[at - 1] + 1
      let right = left - diagonal
      while (
        left < beforeMiddle.length &&
        right < afterMiddle.length &&
        beforeMiddle[left] === afterMiddle[right]
      ) {
        left += 1
        right += 1
      }
      frontier[at] = left
      if (left >= beforeMiddle.length && right >= afterMiddle.length) break search
    }
  }

  const operations: Array<'equal' | 'delete' | 'insert'> = []
  let left = beforeMiddle.length
  let right = afterMiddle.length
  for (let depth = distance; depth >= 0; depth -= 1) {
    const prior = trace[depth]
    const diagonal = left - right
    const at = offset + diagonal
    const previousDiagonal =
      diagonal === -depth || (diagonal !== depth && prior[at - 1] < prior[at + 1])
        ? diagonal + 1
        : diagonal - 1
    const previousLeft = prior[offset + previousDiagonal]
    const previousRight = previousLeft - previousDiagonal
    while (left > previousLeft && right > previousRight) {
      operations.push('equal')
      left -= 1
      right -= 1
    }
    if (depth === 0) break
    if (left === previousLeft) {
      operations.push('insert')
      right -= 1
    } else {
      operations.push('delete')
      left -= 1
    }
  }
  operations.reverse()

  const edits: TextEdit[] = []
  left = outer.beforeStart
  right = outer.afterStart
  let pending: TextEdit | undefined
  const flush = () => {
    if (pending !== undefined) edits.push(pending)
    pending = undefined
  }
  for (const operation of operations) {
    if (operation === 'equal') {
      flush()
      left += 1
      right += 1
      continue
    }
    pending ??= { beforeStart: left, beforeLength: 0, afterStart: right, afterLength: 0 }
    if (operation === 'delete') {
      pending.beforeLength += 1
      left += 1
    } else {
      pending.afterLength += 1
      right += 1
    }
  }
  flush()
  return edits
}

export function mapTextOffsetAcrossEdits(
  offset: number,
  edits: readonly TextEdit[],
  association: -1 | 1,
): number {
  let shift = 0
  for (const edit of edits) {
    const beforeEnd = edit.beforeStart + edit.beforeLength
    const afterEnd = edit.afterStart + edit.afterLength
    if (offset < edit.beforeStart) return offset + shift
    if (offset === edit.beforeStart) {
      return association < 0 ? edit.afterStart : afterEnd
    }
    if (offset < beforeEnd) return association < 0 ? edit.afterStart : afterEnd
    shift = afterEnd - beforeEnd
    if (offset === beforeEnd) return afterEnd
  }
  return offset + shift
}

export interface CommentEndpointOffsets {
  commentStarts?: readonly string[]
  commentStartOffsets?: Readonly<Record<string, number>>
  commentEnds?: readonly string[]
  commentEndOffsets?: Readonly<Record<string, number>>
}

export interface MutableCommentEndpointOffsets {
  commentStarts?: string[]
  commentStartOffsets?: Record<string, number>
  commentEnds?: string[]
  commentEndOffsets?: Record<string, number>
}

export interface MappedCommentEndpointSource extends CommentEndpointOffsets {
  textLength: number
  mapStart(offset: number): number
  mapEnd(offset: number): number
}

export function mergeMappedCommentEndpoints(
  sources: readonly MappedCommentEndpointSource[],
): MutableCommentEndpointOffsets {
  const starts: string[] = []
  const ends: string[] = []
  const startOffsets: Record<string, number> = {}
  const endOffsets: Record<string, number> = {}
  for (const source of sources) {
    for (const id of source.commentStarts ?? []) {
      if (!starts.includes(id)) starts.push(id)
      startOffsets[id] = source.mapStart(source.commentStartOffsets?.[id] ?? 0)
    }
    for (const id of source.commentEnds ?? []) {
      if (!ends.includes(id)) ends.push(id)
      endOffsets[id] = source.mapEnd(source.commentEndOffsets?.[id] ?? source.textLength)
    }
  }
  return {
    ...(starts.length === 0 ? {} : { commentStarts: starts, commentStartOffsets: startOffsets }),
    ...(ends.length === 0 ? {} : { commentEnds: ends, commentEndOffsets: endOffsets }),
  }
}

export function splitCommentEndpointOffsets(
  textLength: number,
  endpoints: CommentEndpointOffsets,
  offset: number,
): { before: MutableCommentEndpointOffsets; after: MutableCommentEndpointOffsets } {
  const beforeStarts = (endpoints.commentStarts ?? []).filter(
    (id) => (endpoints.commentStartOffsets?.[id] ?? 0) < offset,
  )
  const afterStarts = (endpoints.commentStarts ?? []).filter(
    (id) => (endpoints.commentStartOffsets?.[id] ?? 0) >= offset,
  )
  const beforeEnds = (endpoints.commentEnds ?? []).filter(
    (id) => (endpoints.commentEndOffsets?.[id] ?? textLength) <= offset,
  )
  const afterEnds = (endpoints.commentEnds ?? []).filter(
    (id) => (endpoints.commentEndOffsets?.[id] ?? textLength) > offset,
  )
  return {
    before: {
      ...(beforeStarts.length === 0
        ? {}
        : {
            commentStarts: beforeStarts,
            commentStartOffsets: Object.fromEntries(
              beforeStarts.map((id) => [id, endpoints.commentStartOffsets?.[id] ?? 0]),
            ),
          }),
      ...(beforeEnds.length === 0
        ? {}
        : {
            commentEnds: beforeEnds,
            commentEndOffsets: Object.fromEntries(
              beforeEnds.map((id) => [id, endpoints.commentEndOffsets?.[id] ?? textLength]),
            ),
          }),
    },
    after: {
      ...(afterStarts.length === 0
        ? {}
        : {
            commentStarts: afterStarts,
            commentStartOffsets: Object.fromEntries(
              afterStarts.map((id) => [id, (endpoints.commentStartOffsets?.[id] ?? 0) - offset]),
            ),
          }),
      ...(afterEnds.length === 0
        ? {}
        : {
            commentEnds: afterEnds,
            commentEndOffsets: Object.fromEntries(
              afterEnds.map((id) => [
                id,
                (endpoints.commentEndOffsets?.[id] ?? textLength) - offset,
              ]),
            ),
          }),
    },
  }
}

export function removeCommentEndpointIds(
  endpoints: CommentEndpointOffsets,
  removedIds: ReadonlySet<string>,
): MutableCommentEndpointOffsets {
  const commentStarts = (endpoints.commentStarts ?? []).filter((id) => !removedIds.has(id))
  const commentEnds = (endpoints.commentEnds ?? []).filter((id) => !removedIds.has(id))
  const survivingOffsets = (
    ids: readonly string[],
    offsets: Readonly<Record<string, number>> | undefined,
  ): Record<string, number> | undefined => {
    if (offsets === undefined) return undefined
    const entries = ids.flatMap((id) =>
      Object.prototype.hasOwnProperty.call(offsets, id) ? [[id, offsets[id]] as const] : [],
    )
    return entries.length === 0 ? undefined : Object.fromEntries(entries)
  }
  const commentStartOffsets = survivingOffsets(commentStarts, endpoints.commentStartOffsets)
  const commentEndOffsets = survivingOffsets(commentEnds, endpoints.commentEndOffsets)
  return {
    ...(commentStarts.length === 0
      ? {}
      : {
          commentStarts,
          ...(commentStartOffsets === undefined ? {} : { commentStartOffsets }),
        }),
    ...(commentEnds.length === 0
      ? {}
      : {
          commentEnds,
          ...(commentEndOffsets === undefined ? {} : { commentEndOffsets }),
        }),
  }
}

export function rebaseCommentEndpointOffsets(
  beforeText: string,
  afterText: string,
  endpoints: CommentEndpointOffsets,
  knownEdits?: readonly TextEdit[],
): {
  commentStartOffsets?: Record<string, number>
  commentEndOffsets?: Record<string, number>
} {
  if ((endpoints.commentStarts?.length ?? 0) === 0 && (endpoints.commentEnds?.length ?? 0) === 0) {
    return {}
  }
  if (beforeText === afterText) {
    return {
      ...(endpoints.commentStartOffsets === undefined
        ? {}
        : { commentStartOffsets: { ...endpoints.commentStartOffsets } }),
      ...(endpoints.commentEndOffsets === undefined
        ? {}
        : { commentEndOffsets: { ...endpoints.commentEndOffsets } }),
    }
  }
  const edits =
    knownEdits ??
    boundedTextEdits(beforeText, afterText, 'comment endpoint rebase exceeds supported complexity')
  const starts = Object.fromEntries(
    (endpoints.commentStarts ?? []).map((id) => [
      id,
      mapTextOffsetAcrossEdits(endpoints.commentStartOffsets?.[id] ?? 0, edits, 1),
    ]),
  )
  const ends = Object.fromEntries(
    (endpoints.commentEnds ?? []).map((id) => [
      id,
      mapTextOffsetAcrossEdits(endpoints.commentEndOffsets?.[id] ?? beforeText.length, edits, -1),
    ]),
  )
  return {
    ...(Object.keys(starts).length === 0 ? {} : { commentStartOffsets: starts }),
    ...(Object.keys(ends).length === 0 ? {} : { commentEndOffsets: ends }),
  }
}
