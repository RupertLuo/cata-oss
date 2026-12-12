import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { basename } from 'node:path'
import {
  diagnosticFromUnknown,
  failed,
  success,
  type OfficeResult,
} from '@genoffice/office-runtime'

export type SlidesWritableCheck = (filePath: string) => Promise<void>

const checkWritable: SlidesWritableCheck = (filePath) => access(filePath, constants.W_OK)

/** A successfully opened source is read-only when the process cannot write it in place. */
export async function detectSlidesReadOnly(
  filePath: string,
  writableCheck: SlidesWritableCheck = checkWritable,
): Promise<OfficeResult<boolean>> {
  try {
    await writableCheck(filePath)
    return success(false)
  } catch (error) {
    if (isExplicitWriteDenial(error)) return success(true)
    return failed(
      diagnosticFromUnknown(error, {
        module: 'slides',
        operation: 'open',
        stage: 'read',
        message: 'The presentation write permission could not be determined.',
        fileName: basename(filePath.replaceAll('\\', '/')),
        actions: ['retry', 'copy-diagnostics'],
      }),
    )
  }
}

function isExplicitWriteDenial(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
}
