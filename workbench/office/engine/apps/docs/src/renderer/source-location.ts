import { findUniqueSourceText, type SourceTextMatch } from '@genoffice/office-runtime'

/** Locate an existing paragraph/cell; highlight state stays outside the document model. */
export function locateDocumentSource(root: HTMLElement, quote: string, page?: number): SourceTextMatch<HTMLElement> {
  const gaps = page ? [...root.querySelectorAll('.page-gap')] : []
  if (page && page > gaps.length + 1) return { status: 'missing' }
  const top = page && page > 1 ? gaps[page - 2]!.getBoundingClientRect().bottom : -Infinity
  const bottom = page && gaps[page - 1] ? gaps[page - 1]!.getBoundingClientRect().top : Infinity
  function* paragraphs() {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      const element = node as HTMLElement
      yield { value: element, text: /^(P|H[1-6])$/.test(element.tagName) && !element.closest('.page-gap')
        ? element.textContent ?? '' : '' }
    }
  }
  const match = findUniqueSourceText(paragraphs(), quote, element => {
    if (!page) return true
    const rect = element.getBoundingClientRect()
    return rect.bottom > top && rect.top < bottom
  })
  if (match.status !== 'matched') return match
  return { status: 'matched', value: match.value.closest<HTMLElement>('td,th') ?? match.value }
}
