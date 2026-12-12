import { findUniqueSourceText, type SourceTextMatch } from '@genoffice/office-runtime'
import type { RenderNode, RenderSlide, RenderTextLayout } from '@genoffice/pptx-render'

function textOf(layout?: RenderTextLayout): string {
  return layout?.lines.map((line, index) =>
    `${index && line.paraStart ? '\n' : ''}${line.runs.map(run => run.text).join('')}${line.trailingSpace ? ' ' : ''}`,
  ).join('') ?? ''
}
export function locateSlideSource(slides: RenderSlide[], quote: string, page?: number): SourceTextMatch<{ slideIndex: number; nodeId: string }> {
  function* candidates() {
    for (let slideIndex = 0; slideIndex < slides.length; slideIndex++) {
      if (page !== undefined && slideIndex !== page - 1) continue
      const stack: RenderNode[] = [...slides[slideIndex]!.nodes].reverse()
      while (stack.length) {
        const node = stack.pop()!
        const value = { slideIndex, nodeId: node.id }
        if (node.type === 'group') {
          // Charge groups to the shared node budget too, including empty groups.
          yield { value, text: '' }
          for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!)
        } else if (node.type === 'table') {
          yield { value, text: '' }
          for (const cell of node.cells) yield { value, text: textOf(cell.text) }
        } else {
          const text = node.type === 'text' || node.type === 'shape' ? textOf(node.text)
            : node.type === 'chart' ? node.labels.map(label => label.text).join(' ') : ''
          yield { value, text }
        }
      }
    }
  }
  return findUniqueSourceText(candidates(), quote)
}
