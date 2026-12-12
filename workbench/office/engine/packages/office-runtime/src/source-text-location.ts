/** Search existing parsed content once per citation; never parse or OCR another copy. */
export type SourceTextMatch<T> = { status: 'matched'; value: T } | { status: 'missing' | 'ambiguous' | 'budget' }
export function normalizeSourceQuote(text: string): string {
  return text.replace(/\u00ad/g, '').replace(/\s+/gu, ' ').trim()
}
function containsQuote(text: string, quote: string): boolean {
  let offset = text.indexOf(quote)
  while (offset >= 0) {
    const before = text[offset - 1] ?? '', after = text[offset + quote.length] ?? ''
    const joinsLeft = /^[A-Za-z0-9]/.test(quote) && /[A-Za-z0-9.]/.test(before)
    const joinsRight = /[A-Za-z0-9]$/.test(quote) && /[A-Za-z0-9.]/.test(after)
    if (!joinsLeft && !joinsRight) return true
    offset = text.indexOf(quote, offset + 1)
  }
  return false
}
export function findUniqueSourceText<T>(
  candidates: Iterable<{ value: T; text: string }>,
  quote: string,
  accepts: (value: T) => boolean = () => true,
): SourceTextMatch<T> {
  const needle = normalizeSourceQuote(quote)
  if (!needle || quote.length > 2000) return { status: 'missing' }
  let seen = 0, characters = 0, found: { value: T } | undefined
  for (const candidate of candidates) {
    if (++seen > 10000 || (characters += candidate.text.length) > 2 * 1024 * 1024) return { status: 'budget' }
    if (!containsQuote(normalizeSourceQuote(candidate.text), needle) || !accepts(candidate.value)) continue
    if (found && found.value !== candidate.value) return { status: 'ambiguous' }
    found = { value: candidate.value }
  }
  return found ? { status: 'matched', value: found.value } : { status: 'missing' }
}
export function sourceTextLocationMessage(status: 'matched' | 'missing' | 'ambiguous' | 'budget', kind: string): string {
  if (status === 'matched') return `已高亮引用${kind} · 来源快照只读`
  if (status === 'ambiguous') return '原文存在多个匹配位置，未猜测高亮；请提供更完整的摘录或页码。'
  if (status === 'budget') return '内容超出片段定位预算；已保留文件预览。'
  return '未找到与引用摘录一致的内容，未高亮；请核对原文。'
}
