import { Editor } from '@tiptap/core'
import { parseDocx, saveDocx } from '@genoffice/docx-engine'
import { describe, expect, it } from 'vitest'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { blocksToPmDoc, pmDocToSavePlan, type PmNode } from '../src/renderer/editor/convert'
import { editorExtensions } from '../src/renderer/editor/extensions'

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'

const COMMENTS_XML =
  XML_DECL +
  '<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:comment w:id="7" w:author="Alice"><w:p><w:r><w:t>note</w:t></w:r></w:p></w:comment>' +
  '</w:comments>'

const COMMENTED_P =
  '<w:p><w:r><w:t>before </w:t></w:r>' +
  '<w:commentRangeStart w:id="7"/>' +
  '<w:r><w:t>marked</w:t></w:r>' +
  '<w:commentRangeEnd w:id="7"/>' +
  '<w:r><w:commentReference w:id="7"/></w:r>' +
  '<w:r><w:t> after</w:t></w:r></w:p>'

async function loadEditor() {
  const bytes = await buildDocx({
    bodyXml: COMMENTED_P,
    extraParts: [
      {
        path: 'word/comments.xml',
        xml: COMMENTS_XML,
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml',
      },
    ],
  })
  const parsed = await parseDocx(bytes)
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    content: blocksToPmDoc(parsed.blocks) as never,
  })
  return { parsed, editor }
}

describe('comment marks in the editor', () => {
  it('renders the covered run as a comment mark and round-trips untouched as original', async () => {
    const { parsed, editor } = await loadEditor()
    expect(editor.view.dom.querySelector('span[data-comment-ids="7"]')?.textContent).toBe('marked')

    const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    expect(plan.changedCount).toBe(0)
    expect(plan.saveBlocks[0]).toEqual({ kind: 'original', docxIndex: 0 })
    editor.destroy()
  })

  it('keeps commentIds on the regenerated block when the paragraph is edited', async () => {
    const { parsed, editor } = await loadEditor()
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, '!')

    const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    expect(plan.changedCount).toBe(1)
    const block = plan.saveBlocks[0]
    if (block.kind !== 'generated') throw new Error(`expected generated, got ${block.kind}`)
    expect(block.block.runs).toEqual([
      { text: 'before ' },
      { text: 'marked', commentIds: ['7'] },
      { text: ' after!' },
    ])
    editor.destroy()
  })

  it('rebases a partial cross-paragraph endpoint through an editor transaction and reopen', async () => {
    const bytes = await buildDocx({
      bodyXml:
        '<w:p><w:r><w:t>al</w:t></w:r><w:commentRangeStart w:id="7"/>' +
        '<w:r><w:t>pha</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>be</w:t></w:r><w:commentRangeEnd w:id="7"/>' +
        '<w:r><w:commentReference w:id="7"/></w:r><w:r><w:t>ta</w:t></w:r></w:p>',
      extraParts: [
        {
          path: 'word/comments.xml',
          xml: COMMENTS_XML,
          contentType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml',
        },
      ],
    })
    const parsed = await parseDocx(bytes)
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc(parsed.blocks) as never,
    })
    editor.commands.insertContentAt(1, 'X')

    const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    const saved = await saveDocx(parsed, plan.saveBlocks)
    const reopened = await parseDocx(saved)

    expect(reopened.blocks[0].commentStartOffsets).toEqual({ '7': 3 })
    expect(reopened.blocks[1].commentEndOffsets).toEqual({ '7': 2 })
    editor.destroy()
  })

  it('persists transaction-specific endpoint mapping when repeated text has the same result', async () => {
    const bytes = await buildDocx({
      bodyXml:
        '<w:p><w:commentRangeStart w:id="7"/><w:r><w:t>alpha</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>be</w:t></w:r><w:commentRangeEnd w:id="7"/>' +
        '<w:r><w:commentReference w:id="7"/></w:r><w:r><w:t>ta</w:t></w:r></w:p>',
      extraParts: [
        {
          path: 'word/comments.xml',
          xml: COMMENTS_XML,
          contentType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml',
        },
      ],
    })
    const parsed = await parseDocx(bytes)

    async function editSaveAndReopen(position: number) {
      const editor = new Editor({
        element: document.createElement('div'),
        extensions: editorExtensions,
        content: blocksToPmDoc(parsed.blocks) as never,
      })
      editor.commands.insertContentAt(position, 'a')
      expect(editor.getText()).toContain('aalpha')

      const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
      const saved = await saveDocx(parsed, plan.saveBlocks)
      const reopened = await parseDocx(saved)
      editor.destroy()
      return reopened
    }

    const insertedAtStart = await editSaveAndReopen(1)
    const insertedAfterFirstCharacter = await editSaveAndReopen(2)

    expect(insertedAtStart.blocks[0].commentStartOffsets).toEqual({ '7': 1 })
    expect(insertedAfterFirstCharacter.blocks[0].commentStartOffsets).toEqual({ '7': 0 })
    expect(insertedAtStart.blocks[1].commentEndOffsets).toEqual({ '7': 2 })
    expect(insertedAfterFirstCharacter.blocks[1].commentEndOffsets).toEqual({ '7': 2 })
  })

  it('preserves a UTF-16 endpoint after a multi-character ruby atom through save and reopen', async () => {
    const ruby =
      '<w:ruby><w:rubyPr/><w:rt><w:r><w:t>ruby</w:t></w:r></w:rt>' +
      '<w:rubyBase><w:r><w:t>AB</w:t></w:r></w:rubyBase></w:ruby>'
    const bytes = await buildDocx({
      bodyXml:
        `<w:p><w:r>${ruby}</w:r><w:commentRangeStart w:id="7"/>` +
        '<w:r><w:t>tail</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>be</w:t></w:r><w:commentRangeEnd w:id="7"/>' +
        '<w:r><w:commentReference w:id="7"/></w:r><w:r><w:t>ta</w:t></w:r></w:p>',
      extraParts: [
        {
          path: 'word/comments.xml',
          xml: COMMENTS_XML,
          contentType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml',
        },
      ],
    })
    const parsed = await parseDocx(bytes)
    expect(parsed.blocks[0].commentStartOffsets).toEqual({ '7': 2 })
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: blocksToPmDoc(parsed.blocks) as never,
    })

    editor.commands.insertContentAt(3, 'X')

    expect((editor.getJSON() as PmNode).content?.[0].attrs?.commentStartOffsets).toEqual({
      '7': 2,
    })
    const plan = pmDocToSavePlan(editor.getJSON() as PmNode, parsed.blocks)
    const saved = await saveDocx(parsed, plan.saveBlocks)
    const reopened = await parseDocx(saved)
    expect(reopened.blocks[0].commentStartOffsets).toEqual({ '7': 2 })
    expect(reopened.blocks[1].commentEndOffsets).toEqual({ '7': 2 })
    editor.destroy()
  })
})
