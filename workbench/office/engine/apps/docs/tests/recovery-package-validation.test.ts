import JSZip from 'jszip'
import { buildBlankDocx } from '@genoffice/docx-engine'
import { describe, expect, it, vi } from 'vitest'
import { validateDocxPackage } from '../src/main/docx-package-validation'
import { selectRecoveryBytes } from '../src/main/recovery-selection'

const requiredParts = ['[Content_Types].xml', '_rels/.rels', 'word/document.xml'] as const

async function packageWith(parts: readonly string[] = requiredParts): Promise<Buffer> {
  const zip = new JSZip()
  for (const part of parts) zip.file(part, `<${part}>payload</${part}>`)
  return Buffer.from(await zip.generateAsync({ type: 'uint8array', compression: 'STORE' }))
}

async function validDocx(): Promise<Buffer> {
  return Buffer.from(await buildBlankDocx())
}

async function withoutDocumentPart(): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await validDocx())
  zip.remove('word/document.xml')
  return Buffer.from(await zip.generateAsync({ type: 'uint8array' }))
}

async function malformedDocumentXml(): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await validDocx())
  zip.file(
    'word/document.xml',
    '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><broken>',
  )
  return Buffer.from(await zip.generateAsync({ type: 'uint8array' }))
}

async function crcCorruptDocx(): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await validDocx())
  zip.file('corrupt-me.txt', 'payload')
  return corruptStoredPayload(
    Buffer.from(await zip.generateAsync({ type: 'uint8array', compression: 'STORE' })),
  )
}

function corruptStoredPayload(bytes: Buffer): Buffer {
  const corrupt = Buffer.from(bytes)
  const marker = Buffer.from('payload')
  const offset = corrupt.indexOf(marker)
  if (offset < 0) throw new Error('fixture payload missing')
  corrupt[offset] ^= 0xff
  return corrupt
}

describe('recovery package selection', () => {
  it('rejects a ZIP whose stored payload fails CRC validation', async () => {
    const result = await validateDocxPackage(corruptStoredPayload(await packageWith()))
    expect(result.status).toBe('failed')
    if (result.status === 'failed') expect(result.error.code).toBe('PACKAGE_INVALID')
  })

  it.each([
    ['truncated ZIP', async () => (await validDocx()).subarray(0, 30)],
    ['missing required part', withoutDocumentPart],
    ['CRC-corrupt ZIP', crcCorruptDocx],
    ['malformed document XML', malformedDocumentXml],
  ])('keeps and selects a valid recovery when the original is an invalid %s', async (_name, makeOriginal) => {
    const recovery = await validDocx()
    const choose = vi.fn(async () => 'discard' as const)
    const result = await selectRecoveryBytes({
      original: await makeOriginal(),
      recovery,
      originalMtimeMs: 20,
      recoveryMtimeMs: 10,
      choose,
    })

    expect(result).toEqual({ bytes: recovery, recovered: true, deleteRecovery: false })
    expect(choose).not.toHaveBeenCalled()
  })

  it('deletes an older recovery only after the original passes full package validation', async () => {
    const original = await validDocx()
    const result = await selectRecoveryBytes({
      original,
      recovery: await validDocx(),
      originalMtimeMs: 20,
      recoveryMtimeMs: 10,
      choose: vi.fn(),
    })
    expect(result).toEqual({ bytes: original, recovered: false, deleteRecovery: true })
  })
})
