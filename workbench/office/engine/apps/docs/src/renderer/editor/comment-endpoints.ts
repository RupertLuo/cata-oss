import { Extension } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Mapping } from '@tiptap/pm/transform'
import { TRACK_IGNORE } from './revisions'

const FLOW_BLOCKS = new Set(['docParagraph', 'docHeading', 'docListItem'])
const MAPPED_META = 'commentEndpointMapping'

interface EndpointAssignment {
  starts: string[]
  startOffsets: Record<string, number>
  explicitStartOffsets: Set<string>
  ends: string[]
  endOffsets: Record<string, number>
  explicitEndOffsets: Set<string>
  sourceContentChanged: boolean
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function offsetMap(value: unknown): Record<string, number> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, number] =>
      Number.isSafeInteger(entry[1]),
    ),
  )
}

function topLevelFlowAt(
  doc: PmNode,
  position: number,
): { pos: number; node: PmNode; offset: number } | undefined {
  const safe = Math.min(Math.max(position, 0), doc.content.size)
  const resolved = doc.resolve(safe)
  for (let depth = resolved.depth; depth > 0; depth -= 1) {
    const node = resolved.node(depth)
    if (!FLOW_BLOCKS.has(node.type.name)) continue
    return {
      pos: resolved.before(depth),
      node,
      offset: Math.min(Math.max(safe - resolved.start(depth), 0), node.content.size),
    }
  }
  let found: { pos: number; node: PmNode; offset: number } | undefined
  doc.forEach((node, pos) => {
    if (found !== undefined || !FLOW_BLOCKS.has(node.type.name)) return
    const start = pos + 1
    const end = start + node.content.size
    if (safe < start || safe > end) return
    found = { pos, node, offset: Math.min(Math.max(safe - start, 0), node.content.size) }
  })
  return found
}

function inlineNodeTextLength(node: PmNode): number {
  if (node.isText) return node.text?.length ?? 0
  if (node.type.name === 'docRuby') return String(node.attrs.base ?? '').length
  if (node.type.name === 'docInlineMath') return String(node.attrs.text ?? '').length
  if (node.type.name === 'docNoteRef') return String(node.attrs.num ?? 1).length
  if (node.type.name === 'docXeMark') return 0
  if (node.type.name === 'hardBreak') return 1
  return node.textContent.length
}

function textOffsetToPmOffset(block: PmNode, textOffset: number, association: -1 | 1): number {
  const safe = Math.max(textOffset, 0)
  let pmCursor = 0
  let textCursor = 0
  for (let index = 0; index < block.childCount; index += 1) {
    const child = block.child(index)
    const textLength = inlineNodeTextLength(child)
    const textEnd = textCursor + textLength
    if (safe === textCursor) return pmCursor
    if (safe < textEnd) {
      if (child.isText) return pmCursor + safe - textCursor
      return association < 0 ? pmCursor : pmCursor + child.nodeSize
    }
    pmCursor += child.nodeSize
    textCursor = textEnd
    if (safe === textCursor) return pmCursor
  }
  return block.content.size
}

function pmOffsetToTextOffset(block: PmNode, pmOffset: number, association: -1 | 1): number {
  const safe = Math.max(pmOffset, 0)
  let pmCursor = 0
  let textCursor = 0
  for (let index = 0; index < block.childCount; index += 1) {
    const child = block.child(index)
    const pmEnd = pmCursor + child.nodeSize
    const textLength = inlineNodeTextLength(child)
    if (safe === pmCursor) return textCursor
    if (safe < pmEnd) {
      if (child.isText) return textCursor + safe - pmCursor
      return association < 0 ? textCursor : textCursor + textLength
    }
    pmCursor = pmEnd
    textCursor += textLength
    if (safe === pmCursor) return textCursor
  }
  return textCursor
}

function assignmentAt(
  assignments: Map<number, EndpointAssignment>,
  pos: number,
): EndpointAssignment {
  let assignment = assignments.get(pos)
  if (assignment === undefined) {
    assignment = {
      starts: [],
      startOffsets: {},
      explicitStartOffsets: new Set(),
      ends: [],
      endOffsets: {},
      explicitEndOffsets: new Set(),
      sourceContentChanged: false,
    }
    assignments.set(pos, assignment)
  }
  return assignment
}

export const CommentEndpointMappingExtension = Extension.create({
  name: 'commentEndpointMapping',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('commentEndpointMapping'),
        appendTransaction(transactions, oldState, newState) {
          if (transactions.some((transaction) => transaction.getMeta(MAPPED_META))) return null
          const changed = transactions.filter((transaction) => transaction.docChanged)
          if (changed.length === 0) return null
          const mapping = new Mapping()
          for (const transaction of changed) mapping.appendMapping(transaction.mapping)

          const startIds = new Set<string>()
          const endIds = new Set<string>()
          const assignments = new Map<number, EndpointAssignment>()
          oldState.doc.forEach((node, pos) => {
            if (!FLOW_BLOCKS.has(node.type.name)) return
            const starts = stringArray(node.attrs.commentStarts)
            const ends = stringArray(node.attrs.commentEnds)
            const startOffsets = offsetMap(node.attrs.commentStartOffsets)
            const endOffsets = offsetMap(node.attrs.commentEndOffsets)
            for (const id of starts) {
              startIds.add(id)
              const mapped = mapping.map(
                pos + 1 + textOffsetToPmOffset(node, startOffsets[id] ?? 0, 1),
                1,
              )
              const target = topLevelFlowAt(newState.doc, mapped)
              if (target === undefined) continue
              const assignment = assignmentAt(assignments, target.pos)
              if (!assignment.starts.includes(id)) assignment.starts.push(id)
              assignment.startOffsets[id] = pmOffsetToTextOffset(target.node, target.offset, 1)
              if (Object.prototype.hasOwnProperty.call(startOffsets, id)) {
                assignment.explicitStartOffsets.add(id)
              }
              assignment.sourceContentChanged ||= !node.content.eq(target.node.content)
            }
            for (const id of ends) {
              endIds.add(id)
              const mapped = mapping.map(
                pos +
                  1 +
                  textOffsetToPmOffset(
                    node,
                    endOffsets[id] ?? pmOffsetToTextOffset(node, node.content.size, -1),
                    -1,
                  ),
                -1,
              )
              const target = topLevelFlowAt(newState.doc, mapped)
              if (target === undefined) continue
              const assignment = assignmentAt(assignments, target.pos)
              if (!assignment.ends.includes(id)) assignment.ends.push(id)
              assignment.endOffsets[id] = pmOffsetToTextOffset(target.node, target.offset, -1)
              if (Object.prototype.hasOwnProperty.call(endOffsets, id)) {
                assignment.explicitEndOffsets.add(id)
              }
              assignment.sourceContentChanged ||= !node.content.eq(target.node.content)
            }
          })
          if (startIds.size === 0 && endIds.size === 0) return null

          const transaction = newState.tr
            .setMeta(MAPPED_META, true)
            .setMeta(TRACK_IGNORE, true)
            .setMeta('addToHistory', false)
          let updated = false
          const ownerPositions = new Set(assignments.keys())
          newState.doc.forEach((node, pos) => {
            if (!FLOW_BLOCKS.has(node.type.name)) return
            if (
              stringArray(node.attrs.commentStarts).some((id) => startIds.has(id)) ||
              stringArray(node.attrs.commentEnds).some((id) => endIds.has(id))
            ) {
              ownerPositions.add(pos)
            }
          })
          for (const pos of ownerPositions) {
            const node = newState.doc.nodeAt(pos)
            if (node === null || !FLOW_BLOCKS.has(node.type.name)) continue
            const assignment = assignments.get(pos)
            const starts = stringArray(node.attrs.commentStarts).filter((id) => !startIds.has(id))
            const ends = stringArray(node.attrs.commentEnds).filter((id) => !endIds.has(id))
            const startOffsets = offsetMap(node.attrs.commentStartOffsets)
            const endOffsets = offsetMap(node.attrs.commentEndOffsets)
            for (const id of startIds) delete startOffsets[id]
            for (const id of endIds) delete endOffsets[id]
            for (const id of assignment?.starts ?? []) {
              starts.push(id)
              const offset = assignment!.startOffsets[id]
              if (offset !== 0 || assignment!.explicitStartOffsets.has(id)) {
                startOffsets[id] = offset
              }
            }
            const defaultEndOffset = pmOffsetToTextOffset(node, node.content.size, -1)
            for (const id of assignment?.ends ?? []) {
              ends.push(id)
              const offset = assignment!.endOffsets[id]
              if (offset !== defaultEndOffset || assignment!.explicitEndOffsets.has(id)) {
                endOffsets[id] = offset
              }
            }
            const endpointAttrs = {
              commentStarts: starts.length === 0 ? null : starts,
              commentStartOffsets: Object.keys(startOffsets).length === 0 ? null : startOffsets,
              commentEnds: ends.length === 0 ? null : ends,
              commentEndOffsets: Object.keys(endOffsets).length === 0 ? null : endOffsets,
            }
            const endpointAttrsChanged = Object.entries(endpointAttrs).some(
              ([key, value]) => JSON.stringify(node.attrs[key]) !== JSON.stringify(value),
            )
            const ownsMappedEndpoint =
              (assignment?.starts.length ?? 0) > 0 || (assignment?.ends.length ?? 0) > 0
            const commentEndpointsMapped = ownsMappedEndpoint
              ? endpointAttrsChanged || assignment!.sourceContentChanged
                ? true
                : node.attrs.commentEndpointsMapped
              : false
            const attrs = {
              ...node.attrs,
              ...endpointAttrs,
              commentEndpointsMapped,
            }
            if (JSON.stringify(attrs) === JSON.stringify(node.attrs)) continue
            transaction.setNodeMarkup(pos, undefined, attrs)
            updated = true
          }
          return updated ? transaction : null
        },
      }),
    ]
  },
})
