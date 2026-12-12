import JSZip from 'jszip'
import { describe, expect, it, vi } from 'vitest'
import { validateDocxForOpen, validateDocxPackage } from '../src/main/docx-package-validation'

const CFB_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

function cfbWithMarkers(...markers: string[]): Uint8Array {
  return Buffer.concat([
    CFB_SIGNATURE,
    Buffer.alloc(24),
    ...markers.map((marker) => Buffer.from(marker, 'utf16le')),
  ])
}

async function docxWith(parts: string[]): Promise<Uint8Array> {
  const zip = new JSZip()
  for (const part of parts) zip.file(part, '<xml/>')
  return zip.generateAsync({ type: 'uint8array' })
}

describe('validateDocxPackage', () => {
  it('reports encrypted CFB only when both encryption stream markers exist', async () => {
    const encrypted = await validateDocxPackage(
      cfbWithMarkers('EncryptionInfo', 'EncryptedPackage'),
    )
    expect(encrypted.status).toBe('failed')
    if (encrypted.status === 'failed') expect(encrypted.error.code).toBe('PACKAGE_ENCRYPTED')

    for (const bytes of [
      cfbWithMarkers(),
      cfbWithMarkers('EncryptionInfo'),
      cfbWithMarkers('EncryptedPackage'),
    ]) {
      const result = await validateDocxPackage(bytes)
      expect(result.status).toBe('failed')
      if (result.status === 'failed') expect(result.error.code).toBe('PACKAGE_INVALID')
    }
  })

  it('rejects random bytes and a signed but unreadable ZIP without leaking parser messages', async () => {
    const random = await validateDocxPackage(Buffer.from('not an office package'))
    expect(random.status).toBe('failed')
    if (random.status === 'failed') {
      expect(random.error).toMatchObject({ code: 'PACKAGE_INVALID', stage: 'decode' })
      expect(random.error.technicalDetail).toBeUndefined()
    }

    const unreadable = await validateDocxPackage(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff]))
    expect(unreadable.status).toBe('failed')
    if (unreadable.status === 'failed') {
      expect(unreadable.error.code).toBe('PACKAGE_INVALID')
      expect(unreadable.error.technicalDetail).toBeUndefined()
    }
  })

  it('reports the first required missing part in deterministic order', async () => {
    const required = ['[Content_Types].xml', '_rels/.rels', 'word/document.xml']
    for (let present = 0; present < required.length; present += 1) {
      const result = await validateDocxPackage(await docxWith(required.slice(0, present)))
      expect(result.status).toBe('failed')
      if (result.status === 'failed') {
        expect(result.error).toMatchObject({
          code: 'PACKAGE_PART_MISSING',
          context: { packagePart: required[present] },
        })
      }
    }
  })

  it('accepts the smallest ZIP containing all required DOCX parts', async () => {
    const result = await validateDocxPackage(
      await docxWith(['[Content_Types].xml', '_rels/.rels', 'word/document.xml']),
    )
    expect(result).toEqual({ status: 'success', value: undefined, warnings: [] })
  })

  it('preserves preflight diagnostics and does not call the parser for an invalid package', async () => {
    const parse = vi.fn(async () => undefined)
    const result = await validateDocxForOpen(await docxWith([]), parse)

    expect(parse).not.toHaveBeenCalled()
    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'PACKAGE_PART_MISSING',
        context: { packagePart: '[Content_Types].xml' },
      })
    }
  })

  it('maps a post-preflight parser exception to a sanitized OOXML diagnostic', async () => {
    const secret = 'C:\\private\\report.docx contains SECRET_DOCUMENT_TEXT'
    const bytes = await docxWith(['[Content_Types].xml', '_rels/.rels', 'word/document.xml'])
    const result = await validateDocxForOpen(bytes, async () => {
      throw new Error(secret)
    })

    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({ code: 'OOXML_PARSE_FAILED', stage: 'parse' })
      expect(result.error.technicalDetail).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain(secret)
    }
  })
})
