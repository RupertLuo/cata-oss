import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, stat as nodeStat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export class WorkbookSourceModifiedError extends Error {
  constructor() {
    super('The source workbook changed outside GenOffice.')
    this.name = 'WorkbookSourceModifiedError'
  }
}

export interface VerifiedWorkbookSource {
  readonly path: string
  readonly cleanup: () => Promise<void>
}

interface FileIdentity {
  readonly dev: number | bigint
  readonly ino: number | bigint
}

export interface SameWorkbookFileOptions {
  readonly platform?: NodeJS.Platform
  readonly stat?: (path: string) => Promise<FileIdentity>
}

export async function createVerifiedWorkbookSource(
  sourcePath: string,
  expectedSha256: string,
): Promise<VerifiedWorkbookSource> {
  const bytes = await verifiedBytes(sourcePath, expectedSha256)
  const directory = await mkdtemp(join(tmpdir(), 'genoffice-sheets-save-source-'))
  const snapshotPath = join(directory, `${randomUUID()}.xlsx`)
  try {
    await chmod(directory, 0o700)
    await writeFile(snapshotPath, bytes, { flag: 'wx', mode: 0o600 })
    await chmod(snapshotPath, 0o600)
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
  return {
    path: snapshotPath,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  }
}

export async function assertWorkbookSourceUnchanged(
  sourcePath: string,
  expectedSha256: string,
): Promise<void> {
  await verifiedBytes(sourcePath, expectedSha256)
}

export async function sameWorkbookFile(
  left: string,
  right: string,
  options: SameWorkbookFileOptions = {},
): Promise<boolean> {
  const getStat = options.stat ?? nodeStat
  try {
    const [leftStat, rightStat] = await Promise.all([getStat(left), getStat(right)])
    if (hasStableIdentity(leftStat) && hasStableIdentity(rightStat)) {
      return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino
    }
  } catch {
    // Fall back to normalized path identity when native file identity is unavailable.
  }
  const platform = options.platform ?? process.platform
  return normalizedPathIdentity(left, platform) === normalizedPathIdentity(right, platform)
}

async function verifiedBytes(sourcePath: string, expectedSha256: string): Promise<Uint8Array> {
  let bytes: Uint8Array
  try {
    bytes = await readFile(sourcePath)
  } catch {
    throw new WorkbookSourceModifiedError()
  }
  if (sha256(bytes) !== expectedSha256) throw new WorkbookSourceModifiedError()
  return bytes
}

function hasStableIdentity(value: FileIdentity): boolean {
  return value.dev !== 0 && value.ino !== 0
}

function normalizedPathIdentity(path: string, platform: NodeJS.Platform): string {
  const normalized = resolve(path).replaceAll('\\', '/')
  return platform === 'win32' || platform === 'darwin'
    ? normalized.toLocaleLowerCase('en-US')
    : normalized
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
