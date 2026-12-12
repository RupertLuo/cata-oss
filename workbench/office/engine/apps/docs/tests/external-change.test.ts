import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildBlankDocx } from '@genoffice/docx-engine'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { replaceDocxWithValidation } from '../src/main/docx-save-transaction'
import { isExternallyModified, type DiskFileState } from '../src/main/external-change'

const recorded: DiskFileState = { mtimeMs: 1000, size: 42, hash: 'aaa' }

describe('isExternallyModified', () => {
  it('is false when mtime and size still match (no hash read)', async () => {
    const readHash = vi.fn(() => 'zzz')
    await expect(
      isExternallyModified(recorded, { mtimeMs: 1000, size: 42 }, readHash),
    ).resolves.toBe(false)
    expect(readHash).not.toHaveBeenCalled()
  })

  it('is false when the stamp moved but the content hash is unchanged (e.g. touch)', async () => {
    await expect(
      isExternallyModified(recorded, { mtimeMs: 2000, size: 42 }, () => 'aaa'),
    ).resolves.toBe(false)
  })

  // the regression: another program's write must be detected before autosave overwrites it
  it('is true when the content on disk changed', async () => {
    await expect(
      isExternallyModified(recorded, { mtimeMs: 2000, size: 43 }, () => 'bbb'),
    ).resolves.toBe(true)
  })

  it('supports an async hash reader', async () => {
    await expect(
      isExternallyModified(recorded, { mtimeMs: 2000, size: 43 }, async () => 'bbb'),
    ).resolves.toBe(true)
  })

  it('is false without a recorded state (path never tracked)', async () => {
    await expect(
      isExternallyModified(undefined, { mtimeMs: 2000, size: 43 }, () => 'bbb'),
    ).resolves.toBe(false)
  })

  it('is false when the file was deleted (save recreates it)', async () => {
    await expect(isExternallyModified(recorded, null, () => null)).resolves.toBe(false)
  })

  it('is false when the changed file cannot be read back for hashing', async () => {
    await expect(
      isExternallyModified(recorded, { mtimeMs: 2000, size: 43 }, () => null),
    ).resolves.toBe(false)
  })
})

const temporaryDirectories: string[] = []
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

async function targetWith(bytes: Uint8Array) {
  const directory = await mkdtemp(join(tmpdir(), 'docs-save-'))
  temporaryDirectories.push(directory)
  const targetPath = join(directory, 'report.docx')
  await writeFile(targetPath, bytes)
  return { directory, targetPath }
}

describe('replaceDocxWithValidation', () => {
  it('keeps the original byte-identical when generated DOCX validation fails', async () => {
    const original = Buffer.from('original bytes')
    const { directory, targetPath } = await targetWith(original)
    const secret = Buffer.from('C:\\private\\SECRET_DOCUMENT_TEXT')

    const result = await replaceDocxWithValidation({
      targetPath,
      bytes: secret,
      operation: 'save',
      expectedSourceSha256: sha256(original),
    })

    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'SAVE_VERIFY_FAILED',
        stage: 'verify',
        targetChanged: false,
      })
      expect(result.error.context.osCode).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain('SECRET_DOCUMENT_TEXT')
      expect(JSON.stringify(result)).not.toContain('C:\\private')
    }
    expect(await readFile(targetPath)).toEqual(original)
    expect(await readdir(directory)).toEqual(['report.docx'])
  })

  it('reports an external modification and only overwrites on the explicit branch', async () => {
    const opened = Buffer.from('opened bytes')
    const external = Buffer.from('external bytes')
    const replacement = await buildBlankDocx()
    const { targetPath } = await targetWith(external)

    const conflict = await replaceDocxWithValidation({
      targetPath,
      bytes: replacement,
      operation: 'save',
      expectedSourceSha256: sha256(opened),
    })
    expect(conflict.status).toBe('failed')
    if (conflict.status === 'failed') {
      expect(conflict.error).toMatchObject({
        code: 'SAVE_EXTERNAL_MODIFIED',
        actions: expect.arrayContaining(['reload', 'save-as', 'overwrite']),
        targetChanged: false,
      })
    }
    expect(await readFile(targetPath)).toEqual(external)

    const overwrite = await replaceDocxWithValidation({
      targetPath,
      bytes: replacement,
      operation: 'save',
      expectedSourceSha256: sha256(opened),
      overwriteExternal: true,
    })
    expect(overwrite).toMatchObject({
      status: 'success',
      value: { filePath: targetPath, targetChanged: true },
    })
    expect(await readFile(targetPath)).toEqual(Buffer.from(replacement))
  })

  it('rejects an overwrite retry when the target changed again after the prompt observation', async () => {
    const promptObserved = Buffer.from('external version seen by the prompt')
    const changedDuringPrompt = Buffer.from('newer external version')
    const replacement = await buildBlankDocx()
    const { targetPath } = await targetWith(promptObserved)

    const promptObservedSha = sha256(promptObserved)
    await writeFile(targetPath, changedDuringPrompt)

    const result = await replaceDocxWithValidation({
      targetPath,
      bytes: replacement,
      operation: 'save',
      expectedSourceSha256: promptObservedSha,
    })

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_EXTERNAL_MODIFIED', targetChanged: false },
    })
    expect(await readFile(targetPath)).toEqual(changedDuringPrompt)
  })

  it('uses the same validated flow for Save As without an expected target hash', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'docs-save-as-'))
    temporaryDirectories.push(directory)
    const targetPath = join(directory, 'new-report.docx')
    const bytes = await buildBlankDocx()

    const result = await replaceDocxWithValidation({
      targetPath,
      bytes,
      operation: 'save-as',
    })

    expect(result).toMatchObject({
      status: 'success',
      value: { filePath: targetPath, targetChanged: true },
    })
    expect(await readFile(targetPath)).toEqual(Buffer.from(bytes))
  })

  it('writes an immutable snapshot even if the caller mutates its source buffer', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'docs-save-copy-'))
    temporaryDirectories.push(directory)
    const targetPath = join(directory, 'copy.docx')
    const bytes = await buildBlankDocx()
    const expected = Buffer.from(bytes)

    const pending = replaceDocxWithValidation({ targetPath, bytes, operation: 'save-as' })
    bytes.fill(0)

    expect((await pending).status).toBe('success')
    expect(await readFile(targetPath)).toEqual(expected)
  })
})
