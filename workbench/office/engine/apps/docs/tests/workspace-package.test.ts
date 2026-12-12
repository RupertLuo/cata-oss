import { Editor } from '@tiptap/core'
import { buildBlankDocx, parseDocx } from '@genoffice/docx-engine'
import JSZip from 'jszip'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileActionContext } from '../src/renderer/file-actions'
import type { DocState } from '../src/renderer/doc-state'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { setEditorEditable } from '../src/renderer/editor/editable'
import { installDocsWorkspacePackage } from '../src/renderer/workspace-package'

vi.mock('@genoffice/docx-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@genoffice/docx-engine')>()
  return {
    ...actual,
    buildBlankDocx: vi.fn(actual.buildBlankDocx),
    parseDocx: vi.fn(actual.parseDocx),
  }
})

afterEach(() => {
  vi.clearAllMocks()
})

function fixture() {
  const revision = { current: 0, suspended: false }
  const dirty = { current: false }
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
    editable: false,
    onUpdate: () => {
      if (!revision.suspended) {
        revision.current++
        dirty.current = true
      }
    },
  })
  let doc: DocState | null = null
  const setDoc = vi.fn((value: DocState) => {
    doc = value
  })
  const setStatus = vi.fn()
  // The parser uses the real TipTap editor; unrelated presentation setters are inert.
  const ctx = new Proxy(
    { editor, dirtyRef: dirty, contentRevisionRef: revision, setDoc, setStatus },
    {
      get(target, key) {
        if (key === 'doc') return doc
        if (key in target) return Reflect.get(target, key)
        if (typeof key === 'string' && key.startsWith('set')) return () => undefined
        return undefined
      },
    },
  ) as unknown as FileActionContext
  return { ctx, editor, revision, dirty, setDoc, setStatus, doc: () => doc }
}

async function syntheticDocx() {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  )
  zip.file(
    'word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Synthetic meeting minutes</w:t></w:r></w:p><w:sectPr/></w:body></w:document>',
  )
  return zip.generateAsync({ type: 'uint8array' })
}

describe('bound workspace package installation', () => {
  it('initializes from the real package with one parse and remains read-only until its owner marks ready', async () => {
    const f = fixture()
    try {
      const bytes = await syntheticDocx()
      const loading = installDocsWorkspacePackage(f.ctx, bytes, 'session-1', 'minutes.docx')
      expect(f.editor.isEditable).toBe(false)
      expect(f.revision.suspended).toBe(true)
      await loading
      expect(buildBlankDocx).not.toHaveBeenCalled()
      expect(parseDocx).toHaveBeenCalledOnce()
      expect(f.setDoc).toHaveBeenCalledOnce()
      expect(f.doc()).toMatchObject({ filePath: 'cata-office:session-1', fileName: 'minutes.docx' })
      expect(f.editor.getText()).toContain('Synthetic meeting minutes')
      expect(f.editor.isEditable).toBe(false)
      expect(f.dirty.current).toBe(false)
      expect(f.revision).toEqual({ current: 0, suspended: false })
      setEditorEditable(f.editor, true)
      f.editor.commands.insertContentAt(1, 'Edited ')
      expect(f.dirty.current).toBe(true)
    } finally {
      f.editor.destroy()
    }
  })

  it('rejects a broken package without installing an editable blank fallback', async () => {
    const f = fixture()
    try {
      await expect(
        installDocsWorkspacePackage(f.ctx, new Uint8Array([1, 2, 3]), 'session-1', 'minutes.docx'),
      ).rejects.toThrow('could not be installed')
      expect(buildBlankDocx).not.toHaveBeenCalled()
      expect(f.doc()).toBeNull()
      expect(f.setDoc).not.toHaveBeenCalled()
      expect(f.editor.isEditable).toBe(false)
      expect(f.revision.suspended).toBe(false)
      expect(f.dirty.current).toBe(false)
    } finally {
      f.editor.destroy()
    }
  })

  it('reinstalls a confirmed save without changing the existing permission or marking content dirty', async () => {
    const f = fixture()
    try {
      const bytes = await syntheticDocx()
      await installDocsWorkspacePackage(f.ctx, bytes, 'session-1', 'minutes.docx')
      setEditorEditable(f.editor, true)
      f.editor.commands.insertContentAt(1, 'Unsaved ')
      expect(f.dirty.current).toBe(true)
      const revision = f.revision.current
      await installDocsWorkspacePackage(f.ctx, bytes, 'session-1', 'minutes.docx')
      expect(f.editor.getText()).toBe('Synthetic meeting minutes')
      expect(f.editor.isEditable).toBe(true)
      expect(f.dirty.current).toBe(false)
      expect(f.revision.current).toBe(revision)
      expect(buildBlankDocx).not.toHaveBeenCalled()
    } finally {
      f.editor.destroy()
    }
  })
})
