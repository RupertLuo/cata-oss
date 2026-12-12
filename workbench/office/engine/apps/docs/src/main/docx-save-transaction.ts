import { readFile, writeFile } from 'node:fs/promises'
import { parseDocx } from '@genoffice/docx-engine'
import { validatedReplace } from '@genoffice/electron-utils'
import {
  success,
  type OfficeDiagnosticCode,
  type OfficeResult,
  type OfficeSaveOutcome,
} from '@genoffice/office-runtime'
import { validateDocxPackage } from './docx-package-validation'

export interface ReplaceDocxInput {
  targetPath: string
  bytes: Uint8Array
  operation: 'save' | 'save-as'
  expectedSourceSha256?: string
  overwriteExternal?: boolean
  createOnly?: boolean
}

export interface ReplacedDocx extends OfficeSaveOutcome {
  bytes: Buffer
}

export async function replaceDocxWithValidation(
  input: ReplaceDocxInput,
): Promise<OfficeResult<ReplacedDocx>> {
  const immutableBytes = Buffer.from(input.bytes)
  let packageCode: OfficeDiagnosticCode | undefined
  const result = await validatedReplace({
    targetPath: input.targetPath,
    module: 'docs',
    operation: input.operation,
    ...(input.expectedSourceSha256 === undefined
      ? {}
      : { expectedSourceSha256: input.expectedSourceSha256 }),
    ...(input.overwriteExternal === undefined
      ? {}
      : { overwriteExternal: input.overwriteExternal }),
    ...(input.createOnly === undefined ? {} : { createOnly: input.createOnly }),
    async generate(tempPath) {
      await writeFile(tempPath, immutableBytes)
      return immutableBytes
    },
    async validate(tempPath) {
      const candidate = await readFile(tempPath)
      const packageResult = await validateDocxPackage(candidate)
      if (packageResult.status === 'failed') {
        packageCode = packageResult.error.code
        throw new Error('Generated DOCX package validation failed.')
      }
      try {
        await parseDocx(new Uint8Array(candidate))
      } catch {
        packageCode = 'OOXML_PARSE_FAILED'
        throw new Error('Generated DOCX parsing failed.')
      }
    },
  })

  if (result.status !== 'success') {
    if (result.status === 'canceled') return result
    const { technicalDetail: _unsafeDetail, ...safeError } = result.error
    return {
      status: 'failed',
      error: {
        ...safeError,
        ...(result.error.stage === 'verify' && packageCode !== undefined
          ? { technicalDetail: `packageCode=${packageCode}` }
          : {}),
      },
    }
  }
  return success({
    filePath: result.value.filePath,
    targetChanged: result.value.targetChanged,
    bytes: result.value.generated,
  })
}
