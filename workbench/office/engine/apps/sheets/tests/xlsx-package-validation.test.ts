import { describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'

import { openValidatedXlsxPackage, validateXlsxPackage } from '../src/main/xlsx-package-validation'

const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const REQUIRED_PARTS = ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml'] as const

describe('validateXlsxPackage', () => {
  it('recognizes encrypted OOXML only when both CFB stream markers are UTF-16LE', async () => {
    const bytes = Buffer.concat([
      CFB_MAGIC,
      Buffer.alloc(32),
      Buffer.from('EncryptionInfo', 'utf16le'),
      Buffer.alloc(32),
      Buffer.from('EncryptedPackage', 'utf16le'),
    ])

    await expect(validateXlsxPackage(bytes)).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'PACKAGE_ENCRYPTED' },
    })
  })

  it.each([
    ['no markers', Buffer.alloc(64)],
    ['only EncryptionInfo', Buffer.from('EncryptionInfo', 'utf16le')],
    ['only EncryptedPackage', Buffer.from('EncryptedPackage', 'utf16le')],
    ['ASCII markers', Buffer.from('EncryptionInfo padding EncryptedPackage', 'ascii')],
  ])('rejects CFB with %s as PACKAGE_INVALID', async (_name, tail) => {
    await expect(validateXlsxPackage(Buffer.concat([CFB_MAGIC, tail]))).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'PACKAGE_INVALID' },
    })
  })

  it.each([
    ['random bytes', Buffer.from('not an office package')],
    ['a broken ZIP', Buffer.from('PK\x03\x04broken')],
  ])('rejects %s as PACKAGE_INVALID', async (_name, bytes) => {
    await expect(validateXlsxPackage(bytes)).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'PACKAGE_INVALID' },
    })
  })

  it.each([
    [[], '[Content_Types].xml'],
    [['[Content_Types].xml'], '_rels/.rels'],
    [['[Content_Types].xml', '_rels/.rels'], 'xl/workbook.xml'],
  ])('reports the first missing required part in fixed order', async (parts, packagePart) => {
    const bytes = await xlsxBytes(parts)

    await expect(validateXlsxPackage(bytes)).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'PACKAGE_PART_MISSING', context: { packagePart } },
    })
  })

  it('accepts a readable ZIP containing all required workbook parts', async () => {
    await expect(validateXlsxPackage(await xlsxBytes(REQUIRED_PARTS))).resolves.toEqual({
      status: 'success',
      value: undefined,
      warnings: [],
    })
  })
})

describe('openValidatedXlsxPackage', () => {
  it('does not call the sidecar opener when byte validation fails', async () => {
    const open = vi.fn().mockResolvedValue({ sessionId: 'sidecar-session' })

    await expect(openValidatedXlsxPackage(Buffer.from('random bytes'), open)).rejects.toMatchObject(
      {
        code: 'PACKAGE_INVALID',
      },
    )
    expect(open).not.toHaveBeenCalled()
  })

  it('calls the sidecar opener only after a valid package passes', async () => {
    const opened = { sessionId: 'sidecar-session' }
    const open = vi.fn().mockResolvedValue(opened)

    await expect(openValidatedXlsxPackage(await xlsxBytes(REQUIRED_PARTS), open)).resolves.toBe(
      opened,
    )
    expect(open).toHaveBeenCalledTimes(1)
  })
})

async function xlsxBytes(parts: readonly string[]): Promise<Uint8Array> {
  const zip = new JSZip()
  for (const part of parts) zip.file(part, '<xml/>')
  return zip.generateAsync({ type: 'uint8array' })
}
