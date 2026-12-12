import { isSafeEditableFieldSet } from '@genoffice/docx-engine'
import { DOMParser as PmDOMParser, Slice, type Schema } from '@tiptap/pm/model'
import { remapPastedFieldInstanceIds } from './marks'

const FIELD_DATA_ATTRIBUTES = [
  'data-instr-field',
  'data-field-instance-id',
  'data-field-wrapper-instr',
  'data-field-wrapper-instance-id',
  'data-field-inner-instrs',
  'data-field-inner-instance-ids',
] as const

function stringArrayAttribute(value: string | null): string[] | null | false {
  if (value === null) return null
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')
      ? parsed
      : false
  } catch {
    return false
  }
}

function stripUnsafeFieldAttributes(body: HTMLElement) {
  for (const element of body.querySelectorAll<HTMLElement>('[data-instr-field]')) {
    const inner = stringArrayAttribute(element.getAttribute('data-field-inner-instrs'))
    const safe =
      inner !== false &&
      isSafeEditableFieldSet(
        element.getAttribute('data-instr-field') ?? '',
        element.getAttribute('data-field-wrapper-instr'),
        inner,
      )
    if (!safe) {
      for (const attribute of FIELD_DATA_ATTRIBUTES) element.removeAttribute(attribute)
    }
  }
}

/**
 * Clean pasted Word/web HTML and downgrade forged or unsupported field data
 * attributes to ordinary display text before ProseMirror sees them.
 */
export function cleanPastedHtml(html: string): string {
  const cleaned = html
    .replace(/<!--\[if[\s\S]*?<!\[endif\]-->/g, '')
    .replace(/<o:p>[\s\S]*?<\/o:p>/g, '')
    .replace(/<li([^>]*)>\s*<p[^>]*>([\s\S]*?)<\/p>\s*<\/li>/g, '<li$1>$2</li>')
  const dom = new window.DOMParser().parseFromString(cleaned, 'text/html')
  stripUnsafeFieldAttributes(dom.body)
  return dom.body.innerHTML
}

/** App's empty-top-level-paragraph paste path, including the same security and ID transforms as normal paste. */
export function parseEmptyParagraphPastedSlice(schema: Schema, html: string): Slice | null {
  const dom = new window.DOMParser().parseFromString(cleanPastedHtml(html), 'text/html')
  const parsed = PmDOMParser.fromSchema(schema).parse(dom.body)
  if (parsed.content.childCount === 0) return null
  return remapPastedFieldInstanceIds(new Slice(parsed.content, 0, 0))
}
