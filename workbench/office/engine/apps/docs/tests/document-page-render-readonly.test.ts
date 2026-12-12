import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('document page renderer read-only main-process wiring', () => {
  it('loads the pinned DOCX without recovery, archives, recents, disk tracking, or write grants', async () => {
    const source = await readFile(join(__dirname, '../src/main/docs-main.ts'), 'utf8')
    const start = source.indexOf('async function loadDocxForPageRender(')
    const end = source.indexOf('\nfunction saveFailure(', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const loader = source.slice(start, end)

    expect(loader).toContain('await readFile(filePath)')
    expect(loader).toContain('validateDocxForOpen')
    expect(loader).toContain('hash: sha256Hex(bytes)')
    expect(loader).toContain('recovered: false')
    for (const forbidden of [
      'maybeRecoverDocBytes',
      'rememberDiskState',
      'archiveOriginal',
      'pushRecent',
      'allowDocWrite',
    ]) {
      expect(loader).not.toContain(forbidden)
    }
  })

  it('routes only registered render webContents through the read-only loader and empty recents', async () => {
    const source = await readFile(join(__dirname, '../src/main/docs-main.ts'), 'utf8')

    expect(source).toContain('const pageRenderWebContentsIds = new Set<number>()')
    expect(source).toContain('pageRenderWebContentsIds.add(webContentsId)')
    expect(source).toContain('pageRenderWebContentsIds.delete(webContentsId)')
    expect(source).toMatch(
      /pageRenderWebContentsIds\.has\(event\.sender\.id\)\s*\? loadDocxForPageRender/,
    )
    expect(source).toMatch(
      /ipcMain\.handle\('docs:recent',[\s\S]*?pageRenderWebContentsIds\.has\(event\.sender\.id\)\s*\? \[\]/,
    )
  })
})
