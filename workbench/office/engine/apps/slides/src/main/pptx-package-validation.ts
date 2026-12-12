import JSZip from 'jszip'
import {
  failed,
  makeDiagnostic,
  success,
  type OfficeDiagnostic,
  type OfficeDiagnosticCode,
  type OfficeResult,
} from '@genoffice/office-runtime'

import { cfbKind } from './cfb-sniff'
import { failedSlidesOpen } from './slides-diagnostics'

const REQUIRED_PPTX_PARTS = ['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml'] as const

/**
 * Signals that a generated temporary package failed package-level validation.
 * The save pipeline exposes the failure as SAVE_VERIFY_FAILED while retaining
 * causeCode for diagnostics; it must not present the temp candidate as an
 * encrypted/invalid user source.
 */
export class PackageValidationError extends Error {
  readonly causeCode: OfficeDiagnosticCode

  constructor(readonly diagnostic: OfficeDiagnostic) {
    super(diagnostic.message, { cause: diagnostic })
    this.name = 'PackageValidationError'
    this.causeCode = diagnostic.code
  }
}

export async function validatePptxPackage(bytes: Uint8Array): Promise<OfficeResult<void>> {
  const kind = cfbKind(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  if (kind === 'encrypted') {
    return packageFailure(
      'PACKAGE_ENCRYPTED',
      'decode',
      'Password-protected PowerPoint presentations are not supported.',
    )
  }
  if (kind === 'legacy') {
    return packageFailure(
      'PACKAGE_INVALID',
      'decode',
      'Legacy PowerPoint compound documents are not valid PPTX packages.',
    )
  }

  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(bytes)
  } catch (error) {
    return packageFailure('PACKAGE_INVALID', 'decode', 'The file is not a readable PPTX package.', {
      technicalDetail: error instanceof Error ? (error.stack ?? error.message) : String(error),
    })
  }

  for (const packagePart of REQUIRED_PPTX_PARTS) {
    if (zip.file(packagePart) === null) {
      return packageFailure(
        'PACKAGE_PART_MISSING',
        'parse',
        `The PPTX package is missing the required part ${packagePart}.`,
        { packagePart },
      )
    }
  }

  return success(undefined)
}

export async function openValidatedPptx<T>(
  bytes: Uint8Array,
  filePath: string | undefined,
  parse: (source: Uint8Array) => Promise<T>,
): Promise<OfficeResult<T>> {
  const packageResult = await validatePptxPackage(bytes)
  if (packageResult.status === 'failed') return packageResult

  try {
    return success(await parse(bytes))
  } catch (error) {
    return failedSlidesOpen(error, filePath)
  }
}

function packageFailure(
  code: OfficeDiagnosticCode,
  stage: 'decode' | 'parse',
  message: string,
  details: { packagePart?: string; technicalDetail?: string } = {},
): OfficeResult<void> {
  return failed(
    makeDiagnostic({
      code,
      severity: 'error',
      module: 'slides',
      operation: 'open',
      stage,
      message,
      ...(details.technicalDetail === undefined
        ? {}
        : { technicalDetail: details.technicalDetail }),
      recoverable: false,
      actions: ['copy-diagnostics'],
      context: details.packagePart === undefined ? {} : { packagePart: details.packagePart },
      targetChanged: false,
    }),
  )
}
