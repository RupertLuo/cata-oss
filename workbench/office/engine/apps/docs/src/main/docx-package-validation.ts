import JSZip from 'jszip'
import { XMLValidator } from 'fast-xml-parser'
import { parseDocx } from '@genoffice/docx-engine'
import {
  failed,
  makeDiagnostic,
  success,
  type OfficeDiagnosticCode,
  type OfficeResult,
} from '@genoffice/office-runtime'

const CFB_SIGNATURE = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const ZIP_SIGNATURES = new Set([0x04034b50, 0x06054b50, 0x08074b50])
const REQUIRED_PARTS = ['[Content_Types].xml', '_rels/.rels', 'word/document.xml'] as const

function hasPrefix(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.byteLength < prefix.byteLength) return false
  return prefix.every((value, index) => bytes[index] === value)
}

function containsUtf16Le(bytes: Uint8Array, text: string): boolean {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return source.includes(Buffer.from(text, 'utf16le'))
}

function packageFailure(
  code: OfficeDiagnosticCode,
  message: string,
  packagePart?: string,
): OfficeResult<void> {
  return failed(
    makeDiagnostic({
      code,
      severity: 'error',
      module: 'docs',
      operation: 'open',
      stage: 'decode',
      message,
      recoverable: true,
      actions: ['retry', 'open-readonly'],
      context: packagePart === undefined ? {} : { packagePart },
    }),
  )
}

export async function validateDocxPackage(bytes: Uint8Array): Promise<OfficeResult<void>> {
  if (hasPrefix(bytes, CFB_SIGNATURE)) {
    const encrypted =
      containsUtf16Le(bytes, 'EncryptionInfo') && containsUtf16Le(bytes, 'EncryptedPackage')
    return packageFailure(
      encrypted ? 'PACKAGE_ENCRYPTED' : 'PACKAGE_INVALID',
      encrypted
        ? 'This encrypted Word package cannot be opened.'
        : 'This compound file is not a supported Word package.',
    )
  }

  if (bytes.byteLength < 4) return packageFailure('PACKAGE_INVALID', 'Invalid Word package.')
  const signature = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    0,
    true,
  )
  if (!ZIP_SIGNATURES.has(signature)) {
    return packageFailure('PACKAGE_INVALID', 'Invalid Word package.')
  }

  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
  } catch {
    return packageFailure('PACKAGE_INVALID', 'Invalid Word package.')
  }
  for (const part of REQUIRED_PARTS) {
    if (zip.file(part) === null) {
      return packageFailure('PACKAGE_PART_MISSING', 'The Word package is incomplete.', part)
    }
  }
  return success(undefined)
}

export async function validateDocxForOpen(
  bytes: Uint8Array,
  parse: (source: Uint8Array) => Promise<unknown> = parseDocx,
): Promise<OfficeResult<void>> {
  const preflight = await validateDocxPackage(bytes)
  if (preflight.status !== 'success') return preflight
  try {
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
    const documentXml = await zip.file('word/document.xml')!.async('string')
    if (XMLValidator.validate(documentXml) !== true) {
      throw new Error('Malformed word/document.xml')
    }
    await parse(bytes)
    return success(undefined)
  } catch {
    return failed(
      makeDiagnostic({
        code: 'OOXML_PARSE_FAILED',
        severity: 'error',
        module: 'docs',
        operation: 'open',
        stage: 'parse',
        message: 'The Word document could not be parsed.',
        recoverable: true,
        actions: ['retry', 'open-readonly'],
        context: {},
      }),
    )
  }
}
