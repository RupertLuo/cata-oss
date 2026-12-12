import JSZip from 'jszip'
import type { OfficeResult } from '@genoffice/office-runtime'
import { describe, expect, it, vi } from 'vitest'

import { openValidatedPptx, validatePptxPackage } from '../src/main/pptx-package-validation'

const CFB = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

async function zipWith(parts: string[]): Promise<Uint8Array> {
  const zip = new JSZip()
  for (const part of parts) zip.file(part, '<xml/>')
  return zip.generateAsync({ type: 'uint8array' })
}

function expectFailure(result: OfficeResult<unknown>, code: string, packagePart?: string): void {
  expect(result.status).toBe('failed')
  if (result.status !== 'failed') return
  expect(result.error).toMatchObject({
    code,
    module: 'slides',
    operation: 'open',
    context: packagePart === undefined ? {} : { packagePart },
  })
}

describe('validatePptxPackage', () => {
  it('rejects encrypted OOXML CFB only when both encryption streams are present', async () => {
    const bytes = Buffer.concat([
      CFB,
      Buffer.from('EncryptionInfo', 'utf16le'),
      Buffer.alloc(32),
      Buffer.from('EncryptedPackage', 'utf16le'),
    ])

    expectFailure(await validatePptxPackage(bytes), 'PACKAGE_ENCRYPTED')
  })

  it.each([
    ['legacy CFB', Buffer.concat([CFB, Buffer.from('PowerPoint Document', 'utf16le')])],
    [
      'single encryption marker CFB',
      Buffer.concat([CFB, Buffer.from('EncryptionInfo', 'utf16le')]),
    ],
    ['random bytes', Buffer.from('not an office package')],
    ['unreadable zip', Buffer.from('PK\x03\x04broken')],
  ])('rejects %s as an invalid package', async (_label, bytes) => {
    expectFailure(await validatePptxPackage(bytes), 'PACKAGE_INVALID')
  })

  it.each([
    [[], '[Content_Types].xml'],
    [['[Content_Types].xml'], '_rels/.rels'],
    [['[Content_Types].xml', '_rels/.rels'], 'ppt/presentation.xml'],
  ])('reports the first missing required part in order', async (parts, missingPart) => {
    expectFailure(
      await validatePptxPackage(await zipWith(parts)),
      'PACKAGE_PART_MISSING',
      missingPart,
    )
  })

  it('accepts a readable PPTX containing every required part', async () => {
    const result = await validatePptxPackage(
      await zipWith(['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml']),
    )

    expect(result).toEqual({ status: 'success', value: undefined, warnings: [] })
  })

  it('preserves package diagnostics and never calls the engine parser for an invalid package', async () => {
    const parse = vi.fn(async () => ({ parsed: true }))

    const result = await openValidatedPptx(Buffer.from('not a package'), '/tmp/deck.pptx', parse)

    expectFailure(result, 'PACKAGE_INVALID')
    expect(parse).not.toHaveBeenCalled()
  })

  it('maps an engine failure after package validation to OOXML_PARSE_FAILED', async () => {
    const bytes = await zipWith(['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml'])

    const result = await openValidatedPptx(bytes, '/tmp/deck.pptx', async () => {
      throw new Error('engine parse failed')
    })

    expectFailure(result, 'OOXML_PARSE_FAILED')
    if (result.status === 'failed') {
      expect(result.error.context.fileName).toBe('deck.pptx')
    }
  })
})
