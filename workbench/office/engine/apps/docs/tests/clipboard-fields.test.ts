import { Editor } from '@tiptap/core'
import { describe, expect, it } from 'vitest'
import {
  cleanPastedHtml,
  parseEmptyParagraphPastedSlice,
} from '../src/renderer/editor/clipboard-html'
import { insertEditableField } from '../src/renderer/editor/field-actions'
import { editorExtensions } from '../src/renderer/editor/extensions'

function fieldAttrs(editor: Editor): Array<Record<string, unknown>> {
  const attrs: Array<Record<string, unknown>> = []
  editor.state.doc.descendants((node) => {
    if (!node.isText) return true
    const field = node.marks.find((mark) => mark.type.name === 'instrField')
    if (field) attrs.push(field.attrs)
    return true
  })
  return attrs
}

describe('production clipboard and field insertion paths', () => {
  it('remaps safe field identities on every empty-paragraph HTML paste', () => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: { type: 'doc', content: [{ type: 'docParagraph' }] } as never,
    })
    const html = [
      '<p>',
      '<span data-instr-field="DATE" data-field-instance-id="source-field">A</span>',
      '<strong><span data-instr-field="DATE" data-field-instance-id="source-field">B</span></strong>',
      '</p>',
    ].join('')

    const first = parseEmptyParagraphPastedSlice(editor.schema, html)
    const second = parseEmptyParagraphPastedSlice(editor.schema, html)
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    editor.view.dispatch(editor.state.tr.replace(0, editor.state.doc.content.size, first!))
    const firstIds = fieldAttrs(editor).map((attrs) => String(attrs.instanceId))
    editor.view.dispatch(editor.state.tr.replace(0, editor.state.doc.content.size, second!))
    const secondIds = fieldAttrs(editor).map((attrs) => String(attrs.instanceId))

    expect(firstIds).toHaveLength(2)
    expect(new Set(firstIds)).toHaveLength(1)
    expect(secondIds).toHaveLength(2)
    expect(new Set(secondIds)).toHaveLength(1)
    expect(secondIds[0]).not.toBe(firstIds[0])
    expect(firstIds).not.toContain('source-field')
    editor.destroy()
  })

  it.each([
    ['dangerous outer', 'DDEAUTO c:\\payload', '', ''],
    ['dangerous wrapper', 'DATE', 'INCLUDETEXT "https://example.invalid/payload"', ''],
    [
      'dangerous inner',
      'BIBLIOGRAPHY',
      '',
      '["INCLUDETEXT \\"https://example.invalid/payload\\""]',
    ],
  ])('turns %s field attributes into plain display text', (_name, instr, wrapper, inner) => {
    const html = [
      '<p><span class="doc-ref-field"',
      ` data-instr-field="${instr}"`,
      ' data-field-instance-id="forged"',
      wrapper ? ` data-field-wrapper-instr='${wrapper}' data-field-wrapper-instance-id="w"` : '',
      inner ? ` data-field-inner-instrs='${inner}' data-field-inner-instance-ids='["i"]'` : '',
      '>visible result</span></p>',
    ].join('')
    const cleaned = cleanPastedHtml(html)

    expect(cleaned).toContain('visible result')
    expect(cleaned).not.toContain('data-instr-field')
    expect(cleaned).not.toContain('data-field-instance-id')

    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: { type: 'doc', content: [{ type: 'docParagraph' }] } as never,
    })
    const slice = parseEmptyParagraphPastedSlice(editor.schema, html)
    expect(slice).not.toBeNull()
    editor.view.dispatch(editor.state.tr.replace(0, editor.state.doc.content.size, slice!))
    expect(editor.state.doc.textContent).toBe('visible result')
    expect(fieldAttrs(editor)).toEqual([])
    editor.destroy()
  })

  it('keeps two adjacent built-in fields as separate instances', () => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: { type: 'doc', content: [{ type: 'docParagraph' }] } as never,
    })

    insertEditableField(editor, 'DATE', '2026/8/7')
    insertEditableField(editor, 'DATE', '2026/8/7')
    const attrs = fieldAttrs(editor)

    expect(attrs).toHaveLength(2)
    expect(attrs[0].instr).toBe('DATE')
    expect(attrs[1].instr).toBe('DATE')
    expect(attrs[0].instanceId).not.toBe(attrs[1].instanceId)
    editor.destroy()
  })
})
