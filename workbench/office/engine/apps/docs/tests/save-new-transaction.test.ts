import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildBlankDocx } from '@genoffice/docx-engine'
import { afterEach, describe, expect, it } from 'vitest'
import { saveNewDocxWithUniquePath } from '../src/main/save-new-transaction'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'docs-save-new-'))
  directories.push(path)
  return path
}

describe('saveNewDocxWithUniquePath', () => {
  it('atomically gives concurrent tabs different committed targets', async () => {
    const dir = await directory()
    const bytes = await buildBlankDocx()

    const [first, second] = await Promise.all([
      saveNewDocxWithUniquePath(dir, 'Untitled.docx', bytes),
      saveNewDocxWithUniquePath(dir, 'Untitled.docx', bytes),
    ])

    expect(first.status).toBe('success')
    expect(second.status).toBe('success')
    if (first.status !== 'success' || second.status !== 'success') return
    expect(new Set([first.value.filePath, second.value.filePath])).toEqual(
      new Set([join(dir, 'Untitled.docx'), join(dir, 'Untitled-2.docx')]),
    )
    expect(await readdir(dir)).toEqual(['Untitled-2.docx', 'Untitled.docx'])
  })

  it('never overwrites or deletes an external candidate and advances to the next name', async () => {
    const dir = await directory()
    const externalPath = join(dir, 'Untitled.docx')
    const external = Buffer.from('external owner')
    await writeFile(externalPath, external)

    const result = await saveNewDocxWithUniquePath(dir, 'Untitled.docx', await buildBlankDocx())

    expect(result).toMatchObject({
      status: 'success',
      value: { filePath: join(dir, 'Untitled-2.docx') },
    })
    expect(await readFile(externalPath)).toEqual(external)
  })

  it('leaves no user-visible target when validation fails', async () => {
    const dir = await directory()

    const result = await saveNewDocxWithUniquePath(
      dir,
      'Untitled.docx',
      Buffer.from('not a docx'),
    )

    expect(result.status).toBe('failed')
    expect(await readdir(dir)).toEqual([])
  })
})
