import { randomBytes } from 'node:crypto'
import { rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** Transient Windows codes: antivirus/indexer briefly locks the rename target. */
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_RETRIES = 4

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface AtomicWriteOperations {
  rename(sourcePath: string, targetPath: string): Promise<void>
  delay(milliseconds: number): Promise<void>
}

/**
 * Same-dir temp file + rename, so a crash mid-write can't truncate the target.
 * Rename-over-existing fails transiently on Windows under Defender/indexer
 * locks: retry with backoff, then fail without ever writing the target in place.
 * This helper is recovery-only; user-document saves use validated replacement.
 */
export async function atomicWriteFile(
  filePath: string,
  data: Buffer,
  operations: Partial<AtomicWriteOperations> = {},
): Promise<void> {
  const tmp = join(
    dirname(filePath),
    `.${basename(filePath)}.${randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    await writeFile(tmp, data)
    const renameFile = operations.rename ?? rename
    const delay = operations.delay ?? sleep
    for (let attempt = 0; ; attempt++) {
      try {
        await renameFile(tmp, filePath)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? ''
        if (!RETRYABLE_RENAME_CODES.has(code) || attempt >= RENAME_RETRIES) throw err
        await delay(50 * 2 ** attempt)
      }
    }
  } catch (err) {
    try {
      await unlink(tmp)
    } catch {
      /* tmp never created */
    }
    throw err
  }
}

/** 'PK\x03\x04' local-file-header check — cheap docx/zip sanity test. */
export function looksLikeZip(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50
}
