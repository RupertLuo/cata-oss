import { expect, it } from 'vitest'
import type { RenderNode, RenderSlide } from '@genoffice/pptx-render'
import { locateSlideSource } from '../src/renderer/source-location'
const text = (value: string) => ({ lines: [{ runs: [{ text: value }] }] })
const node = (id: string, value: string) => ({ id, type: 'text', text: text(value) }) as RenderNode
const slide = (nodes: RenderNode[]) => ({ nodes }) as RenderSlide
it('finds native grouped elements and scopes repeated labels to the cited slide', () => {
  const pages = [slide([node('a', 'Email 91.7%')]), slide([{ id: 'g', type: 'group', children: [node('b', 'Email 91.7%')] } as RenderNode])]
  expect(locateSlideSource(pages, 'Email 91.7%').status).toBe('ambiguous')
  expect(locateSlideSource(pages, 'Email 91.7%', 2)).toEqual({ status: 'matched', value: { slideIndex: 1, nodeId: 'b' } })
})
it('matches a native table or chart without creating a second parsed representation', () => {
  const pages = [slide([{ id: 't', type: 'table', cells: [{ text: text('SLA 91.7%') }, { text: text('SLA 91.7%') }] } as RenderNode,
    { id: 'c', type: 'chart', labels: [{ text: 'Revenue' }, { text: '100' }] } as RenderNode])]
  expect(locateSlideSource(pages, 'SLA 91.7%')).toEqual({ status: 'matched', value: { slideIndex: 0, nodeId: 't' } })
  expect(locateSlideSource(pages, 'Revenue 100')).toEqual({ status: 'matched', value: { slideIndex: 0, nodeId: 'c' } })
})
