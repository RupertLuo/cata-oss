import { join } from 'node:path'
import { replaceDocxWithValidation } from './docx-save-transaction'

/**
 * Commits a validated DOCX using hard-link creation, an atomic no-clobber
 * primitive on Windows (NTFS) and macOS (APFS/HFS+). EEXIST advances the name;
 * no code in this flow ever unlinks or renames the user-visible target.
 */
export async function saveNewDocxWithUniquePath(
  directory: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<Awaited<ReturnType<typeof replaceDocxWithValidation>>> {
  const dot = fileName.lastIndexOf('.')
  const base = dot > 0 ? fileName.slice(0, dot) : fileName
  const extension = dot > 0 ? fileName.slice(dot) : ''

  for (let suffix = 1; ; suffix += 1) {
    const targetPath = join(
      directory,
      suffix === 1 ? fileName : `${base}-${suffix}${extension}`,
    )
    const result = await replaceDocxWithValidation({
      targetPath,
      bytes,
      operation: 'save-as',
      createOnly: true,
    })
    if (result.status === 'failed' && result.error.code === 'SAVE_EXTERNAL_MODIFIED') continue
    return result
  }
}
