import JSZip from 'jszip'

import {
  failed,
  makeDiagnostic,
  success,
  type OfficeDiagnosticCode,
  type OfficeResult,
} from '@genoffice/office-runtime'

const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const ENCRYPTION_INFO_UTF16 = Buffer.from('EncryptionInfo', 'utf16le')
const ENCRYPTED_PACKAGE_UTF16 = Buffer.from('EncryptedPackage', 'utf16le')
const REQUIRED_PARTS = ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml'] as const

export async function validateXlsxPackage(bytes: Uint8Array): Promise<OfficeResult<void>> {
  const buffer = Buffer.from(bytes)
  if (buffer.subarray(0, CFB_MAGIC.length).equals(CFB_MAGIC)) {
    if (buffer.includes(ENCRYPTION_INFO_UTF16) && buffer.includes(ENCRYPTED_PACKAGE_UTF16)) {
      return packageFailure('PACKAGE_ENCRYPTED')
    }
    return packageFailure('PACKAGE_INVALID')
  }

  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(buffer)
  } catch {
    return packageFailure('PACKAGE_INVALID')
  }

  for (const packagePart of REQUIRED_PARTS) {
    if (!zip.file(packagePart)) {
      return packageFailure('PACKAGE_PART_MISSING', packagePart)
    }
  }
  return success(undefined)
}

export async function openValidatedXlsxPackage<T>(
  bytes: Uint8Array,
  open: () => Promise<T>,
): Promise<T> {
  const validation = await validateXlsxPackage(bytes)
  if (validation.status === 'failed') throw validation.error
  if (validation.status === 'canceled') {
    throw new Error('XLSX package validation was unexpectedly canceled.')
  }
  return open()
}

function packageFailure(
  code: Extract<
    OfficeDiagnosticCode,
    'PACKAGE_ENCRYPTED' | 'PACKAGE_INVALID' | 'PACKAGE_PART_MISSING'
  >,
  packagePart?: string,
): OfficeResult<void> {
  return failed(
    makeDiagnostic({
      code,
      severity: 'error',
      module: 'sheets',
      operation: 'open',
      stage: 'parse',
      message:
        code === 'PACKAGE_ENCRYPTED'
          ? 'The spreadsheet package is encrypted.'
          : code === 'PACKAGE_PART_MISSING'
            ? 'The spreadsheet package is missing a required part.'
            : 'The spreadsheet package is invalid.',
      recoverable: false,
      actions: [],
      context: packagePart === undefined ? {} : { packagePart },
    }),
  )
}
