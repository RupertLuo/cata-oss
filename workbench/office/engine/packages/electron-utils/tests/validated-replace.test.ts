import { createHash } from 'node:crypto'
import {
  link as linkFile,
  mkdtemp,
  readFile,
  readdir,
  rename as renameFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const fsSpies = vi.hoisted(() => ({
  writeFile: vi.fn<typeof import('node:fs/promises').writeFile>(),
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  fsSpies.writeFile.mockImplementation(actual.writeFile)
  return { ...actual, writeFile: fsSpies.writeFile }
})

import { validatedReplace } from '../src/validated-replace'

const temporaryDirectories: string[] = []

function sha256(contents: string) {
  return createHash('sha256').update(contents).digest('hex')
}

async function temporaryTarget(contents = 'original') {
  const directory = await mkdtemp(join(tmpdir(), 'validated-replace-'))
  temporaryDirectories.push(directory)
  const targetPath = join(directory, 'document.docx')
  await writeFile(targetPath, contents)
  return { directory, targetPath }
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('validatedReplace', () => {
  it('create-only commits a validated temp without replacing an existing target', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'validated-create-only-'))
    temporaryDirectories.push(directory)
    const targetPath = join(directory, 'new.docx')

    const result = await validatedReplace({
      targetPath,
      module: 'docs',
      operation: 'save-as',
      createOnly: true,
      async generate(tempPath) {
        await writeFile(tempPath, 'validated bytes')
        return 'generated'
      },
      async validate() {},
    })

    expect(result).toMatchObject({ status: 'success', value: { generated: 'generated' } })
    expect(await readFile(targetPath, 'utf8')).toBe('validated bytes')
    expect(await readdir(directory)).toEqual(['new.docx'])
  })

  it('create-only never clobbers an external file created at the commit boundary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'validated-create-race-'))
    temporaryDirectories.push(directory)
    const targetPath = join(directory, 'new.docx')
    const link = vi.fn(async (sourcePath: string, destinationPath: string) => {
      await writeFile(destinationPath, 'external bytes')
      await linkFile(sourcePath, destinationPath)
    })

    const result = await validatedReplace(
      {
        targetPath,
        module: 'docs',
        operation: 'save-as',
        createOnly: true,
        async generate(tempPath) {
          await writeFile(tempPath, 'our bytes')
          return 'generated'
        },
        async validate() {},
      },
      { link },
    )

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'SAVE_EXTERNAL_MODIFIED', targetChanged: false },
    })
    expect(await readFile(targetPath, 'utf8')).toBe('external bytes')
    expect(await readdir(directory)).toEqual(['new.docx'])
  })
  it('leaves the original byte-identical and cleans the temporary file when generation fails', async () => {
    const { directory, targetPath } = await temporaryTarget()

    const result = await validatedReplace({
      targetPath,
      module: 'docs',
      operation: 'save',
      async generate(tempPath) {
        await writeFile(tempPath, 'partial')
        throw new Error('generator failed')
      },
      async validate() {},
    })

    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'SAVE_TEMP_WRITE_FAILED',
        stage: 'write-temp',
        targetChanged: false,
      })
    }
    expect(await readFile(targetPath, 'utf8')).toBe('original')
    expect(await readdir(directory)).toEqual(['document.docx'])
  })

  it('deletes the temporary output and leaves the original byte-identical when validation fails', async () => {
    const { directory, targetPath } = await temporaryTarget()

    const result = await validatedReplace({
      targetPath,
      module: 'docs',
      operation: 'save',
      async generate(tempPath) {
        await writeFile(tempPath, 'invalid candidate')
        return { revision: 1 }
      },
      async validate() {
        throw new Error('invalid package')
      },
    })

    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'SAVE_VERIFY_FAILED',
        stage: 'verify',
        targetChanged: false,
      })
    }
    expect(await readFile(targetPath, 'utf8')).toBe('original')
    expect(await readdir(directory)).toEqual(['document.docx'])
  })

  it('rejects an externally modified source after generating and validating the candidate', async () => {
    const { directory, targetPath } = await temporaryTarget()
    let validated = false

    const result = await validatedReplace({
      targetPath,
      module: 'docs',
      operation: 'save',
      expectedSourceSha256: sha256('opened version'),
      async generate(tempPath) {
        await writeFile(tempPath, 'replacement')
        return { revision: 2 }
      },
      async validate(tempPath) {
        expect(await readFile(tempPath, 'utf8')).toBe('replacement')
        validated = true
      },
    })

    expect(validated).toBe(true)
    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'SAVE_EXTERNAL_MODIFIED',
        stage: 'external-check',
        targetChanged: false,
      })
    }
    expect(await readFile(targetPath, 'utf8')).toBe('original')
    expect(await readdir(directory)).toEqual(['document.docx'])
  })

  it('retries replace EPERM four times, then fails without writing the target directly', async () => {
    const { directory, targetPath } = await temporaryTarget()
    fsSpies.writeFile.mockClear()
    const rename = vi.fn(async () => {
      throw Object.assign(new Error('replace denied'), { code: 'EPERM' })
    })
    const delay = vi.fn(async (_milliseconds: number) => {})

    const result = await validatedReplace(
      {
        targetPath,
        module: 'docs',
        operation: 'save',
        async generate(tempPath) {
          await writeFile(tempPath, 'replacement')
          return { revision: 3 }
        },
        async validate() {},
      },
      { rename, delay },
    )

    expect(rename).toHaveBeenCalledTimes(5)
    expect(delay.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([50, 100, 200, 400])
    expect(fsSpies.writeFile.mock.calls.every(([filePath]) => filePath !== targetPath)).toBe(true)
    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'SAVE_REPLACE_FAILED',
        stage: 'replace-target',
        targetChanged: false,
        context: { osCode: 'EPERM' },
      })
    }
    expect(await readFile(targetPath, 'utf8')).toBe('original')
    expect(await readdir(directory)).toEqual(['document.docx'])
  })

  it('rechecks the source hash after a retry delay and preserves an external modification', async () => {
    const { directory, targetPath } = await temporaryTarget()
    const rename = vi
      .fn<(sourcePath: string, destinationPath: string) => Promise<void>>()
      .mockRejectedValueOnce(Object.assign(new Error('replace denied'), { code: 'EPERM' }))
      .mockImplementation(renameFile)
    const delay = vi.fn(async (_milliseconds: number) => {
      await writeFile(targetPath, 'external version')
    })

    const result = await validatedReplace(
      {
        targetPath,
        module: 'docs',
        operation: 'save',
        expectedSourceSha256: sha256('original'),
        async generate(tempPath) {
          await writeFile(tempPath, 'replacement')
          return { revision: 4 }
        },
        async validate() {},
      },
      { rename, delay },
    )

    expect(rename).toHaveBeenCalledTimes(1)
    expect(delay).toHaveBeenCalledOnce()
    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({
        code: 'SAVE_EXTERNAL_MODIFIED',
        stage: 'external-check',
        targetChanged: false,
      })
    }
    expect(await readFile(targetPath, 'utf8')).toBe('external version')
    expect(await readdir(directory)).toEqual(['document.docx'])
  })

  it('replaces the target from a same-directory random temp and returns the generator value', async () => {
    const { directory, targetPath } = await temporaryTarget()
    let generatedPath = ''

    const result = await validatedReplace({
      targetPath,
      module: 'docs',
      operation: 'save',
      expectedSourceSha256: sha256('opened version'),
      overwriteExternal: true,
      async generate(tempPath) {
        generatedPath = tempPath
        await writeFile(tempPath, 'replacement')
        return { revision: 5 }
      },
      async validate(tempPath) {
        expect(await readFile(tempPath, 'utf8')).toBe('replacement')
      },
    })

    expect(dirname(generatedPath)).toBe(directory)
    expect(basename(generatedPath)).toMatch(/^\.[0-9a-f-]+-document\.docx$/)
    expect(result).toEqual({
      status: 'success',
      value: {
        filePath: targetPath,
        targetChanged: true,
        generated: { revision: 5 },
      },
      warnings: [],
    })
    expect(await readFile(targetPath, 'utf8')).toBe('replacement')
    expect(await readdir(directory)).toEqual(['document.docx'])
  })
})
