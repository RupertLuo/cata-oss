import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  documentPageRenderInternals,
  executeDocumentPageRender,
  type DocumentPageCompositor,
  type DocumentPageRenderResponse,
} from '../src/main/document-page-renderer'

const roots: string[] = []

afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(ext = '.docx'): Promise<{ root: string; file: string }> {
  const root = await mkdtemp(join(tmpdir(), 'cata-doc-render-test-'))
  roots.push(root)
  const file = join(root, `input${ext}`)
  await writeFile(file, 'fixture')
  return { root, file }
}

const RED_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==',
  'base64',
)
const BLUE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function compositor(
  pages: Array<{ page: number; png: Buffer }> = [
    { page: 1, png: RED_PNG },
    { page: 2, png: BLUE_PNG },
  ],
): DocumentPageCompositor {
  return { render: async () => pages }
}

function expectError(response: DocumentPageRenderResponse, code: string): void {
  expect(response).toEqual({
    protocol_version: 1,
    error: { code, message: expect.any(String) },
  })
}

describe('document page renderer contract', () => {
  it.each([0, -1, 2_147_483_648])('rejects an invalid worker timeout: %s', async (timeoutMs) => {
    const { file } = await fixture()
    expectError(
      await executeDocumentPageRender(
        { protocol_version: 1, file_path: file },
        compositor([{ page: 1, png: RED_PNG }]),
        { timeoutMs },
      ),
      'invalid_arguments',
    )
  })

  it('claims only a final output directory this request created exclusively', async () => {
    const { root } = await fixture()
    const existing = join(root, 'existing')
    const created = join(root, 'nested', 'created')
    await mkdir(existing)

    expect(await documentPageRenderInternals.ensureFinalOutputDirectory(existing)).toBe(false)
    expect(await documentPageRenderInternals.ensureFinalOutputDirectory(created)).toBe(true)
    expect((await lstat(created)).isDirectory()).toBe(true)
  })

  it('locally unwinds the lock and request-created directory when acquisition fails', async () => {
    const { root, file } = await fixture()
    const createdParent = join(root, 'request-created-parent')
    const output = join(createdParent, 'nested', 'acquisition-failure')

    await expect(
      documentPageRenderInternals.createOutputTransaction(
        { protocol_version: 1, file_path: file, output_dir: output },
        { createStageDir: async () => Promise.reject(new Error('injected stage failure')) },
      ),
    ).rejects.toThrow('injected stage failure')

    expect(await lstat(output).catch(() => null)).toBeNull()
    expect(await lstat(createdParent).catch(() => null)).toBeNull()
  })

  it('publishes by exclusive same-volume link without overwriting a late target', async () => {
    const { root } = await fixture()
    const staged = join(root, 'staged.png')
    const target = join(root, 'page-1.png')
    await writeFile(staged, RED_PNG)
    await writeFile(target, 'competitor')

    await expect(
      documentPageRenderInternals.publishStagedFileExclusive(staged, target),
    ).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await readFile(target, 'utf8')).toBe('competitor')
    expect(await readFile(staged)).toEqual(RED_PNG)
  })

  it('does not roll back a same-byte replacement with a different file identity', async () => {
    const { root } = await fixture()
    const staged = join(root, 'staged.png')
    const target = join(root, 'page-1.png')
    await writeFile(staged, RED_PNG)
    await documentPageRenderInternals.publishStagedFileExclusive(staged, target)
    expect((await lstat(staged)).isFile()).toBe(true)

    await unlink(target)
    await writeFile(target, RED_PNG)
    await documentPageRenderInternals.unlinkIfSameFileIdentity(target, staged)

    expect(await readFile(target)).toEqual(RED_PNG)
  })

  it('publishes ordered absolute sequential PNG paths from a closed versioned request', async () => {
    const { root, file } = await fixture()
    const output = join(root, 'pages')

    const response = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: output },
      compositor([
        { page: 2, png: BLUE_PNG },
        { page: 1, png: RED_PNG },
      ]),
    )

    expect(response).toEqual({
      protocol_version: 1,
      images: [join(output, 'page-1.png'), join(output, 'page-2.png')].map((path) => resolve(path)),
      count: 2,
    })
    expect(await readFile(join(output, 'page-1.png'))).toEqual(RED_PNG)
    expect(await readFile(join(output, 'page-2.png'))).toEqual(BLUE_PNG)
    expect(await readdir(output)).toEqual(['page-1.png', 'page-2.png'])
  })

  it.each([
    ['non-object', null],
    ['wrong protocol', { protocol_version: 2, file_path: 'C:\\input.docx' }],
    ['missing file path', { protocol_version: 1 }],
    ['relative file path', { protocol_version: 1, file_path: 'input.docx' }],
    [
      'relative output path',
      { protocol_version: 1, file_path: 'C:\\input.docx', output_dir: 'pages' },
    ],
    ['unknown property', { protocol_version: 1, file_path: 'C:\\input.docx', open_file: true }],
  ])('rejects %s without launching a compositor', async (_name, request) => {
    let launched = false
    const response = await executeDocumentPageRender(request, {
      render: async () => {
        launched = true
        return []
      },
    })
    expectError(response, 'invalid_arguments')
    expect(launched).toBe(false)
  })

  it('rejects missing files, directories and unsupported extensions before launch', async () => {
    const { root, file } = await fixture('.txt')
    const requests = [
      { protocol_version: 1, file_path: join(root, 'missing.docx') },
      { protocol_version: 1, file_path: root },
      { protocol_version: 1, file_path: file },
    ]
    let launches = 0
    for (const request of requests) {
      const response = await executeDocumentPageRender(request, {
        render: async () => {
          launches += 1
          return []
        },
      })
      expectError(response, request === requests[2] ? 'unsupported_format' : 'invalid_arguments')
    }
    expect(launches).toBe(0)
  })

  it('reports the explicit legacy DOC converter dependency error without parsing as OOXML', async () => {
    const { file } = await fixture('.doc')
    let launched = false
    const response = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file },
      {
        render: async () => {
          launched = true
          return []
        },
      },
    )
    expectError(response, 'legacy_doc_converter_unavailable')
    expect(launched).toBe(false)
  })

  it('rejects input and output paths that traverse a symlink or junction', async () => {
    const { root, file } = await fixture()
    const inputLink = join(root, 'linked.docx')
    const realOutput = join(root, 'real-output')
    const outputLink = join(root, 'linked-output')
    await mkdir(realOutput)
    try {
      await symlink(file, inputLink, 'file')
      await symlink(realOutput, outputLink, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      return
    }

    expectError(
      await executeDocumentPageRender({ protocol_version: 1, file_path: inputLink }, compositor()),
      'invalid_arguments',
    )
    expectError(
      await executeDocumentPageRender(
        { protocol_version: 1, file_path: file, output_dir: outputLink },
        compositor(),
      ),
      'invalid_arguments',
    )
  })

  it('renders from a pinned request-owned input snapshot when the source later changes', async () => {
    const { file } = await fixture()
    await writeFile(file, 'original input')
    const snapshot = await documentPageRenderInternals.createPinnedInputSnapshot(file)
    await writeFile(file, 'replacement input')

    expect(await readFile(snapshot.filePath, 'utf8')).toBe('original input')
    await snapshot.cleanup()
    expect(await lstat(snapshot.filePath).catch(() => null)).toBeNull()
  })

  it('preserves a replacement directory installed at the pinned-input cleanup path', async () => {
    const { root, file } = await fixture()
    const snapshot = await documentPageRenderInternals.createPinnedInputSnapshot(file)
    const snapshotDir = resolve(snapshot.filePath, '..')
    const preservedOwned = join(root, 'preserved-owned-snapshot')
    const quarantine = join(root, 'snapshot-quarantine')
    const [directory, input] = await Promise.all([
      lstat(snapshotDir, { bigint: true }),
      lstat(snapshot.filePath, { bigint: true }),
    ])

    await documentPageRenderInternals.cleanupPinnedInputSnapshot(
      {
        directory: snapshotDir,
        directoryIdentity: { dev: directory.dev, ino: directory.ino },
        file: snapshot.filePath,
        fileIdentity: { dev: input.dev, ino: input.ino },
      },
      {
        createQuarantinePath: () => quarantine,
        afterRename: async (isolatedPath) => {
          await rename(isolatedPath, preservedOwned)
          await mkdir(isolatedPath)
          await writeFile(join(isolatedPath, 'replacement.txt'), 'replacement')
        },
      },
    )

    expect(await readFile(join(quarantine, 'replacement.txt'), 'utf8')).toBe('replacement')
    expect(await readFile(join(preservedOwned, 'input.docx'), 'utf8')).toBe('fixture')
  })

  it('preserves a replacement file installed inside the pinned-input directory', async () => {
    const { root, file } = await fixture()
    const snapshot = await documentPageRenderInternals.createPinnedInputSnapshot(file)
    const snapshotDir = resolve(snapshot.filePath, '..')
    const quarantine = join(root, 'snapshot-file-quarantine')
    const [directory, input] = await Promise.all([
      lstat(snapshotDir, { bigint: true }),
      lstat(snapshot.filePath, { bigint: true }),
    ])
    await unlink(snapshot.filePath)
    await writeFile(snapshot.filePath, 'replacement')

    await documentPageRenderInternals.cleanupPinnedInputSnapshot(
      {
        directory: snapshotDir,
        directoryIdentity: { dev: directory.dev, ino: directory.ino },
        file: snapshot.filePath,
        fileIdentity: { dev: input.dev, ino: input.ino },
      },
      { createQuarantinePath: () => quarantine },
    )

    expect(await readFile(join(quarantine, 'input.docx'), 'utf8')).toBe('replacement')
  })

  it('rejects a compressed DOCX above the pinned byte ceiling before reading or allocating it', async () => {
    const { file } = await fixture()
    await writeFile(file, Buffer.alloc(32, 7))
    const readChunk = vi.fn()

    const outcome = await documentPageRenderInternals
      .createPinnedInputSnapshot(file, {
        signal: new AbortController().signal,
        maxInputBytes: 16,
        readChunk,
      })
      .then(
        (snapshot) => ({ snapshot }),
        (error: unknown) => ({ error }),
      )
    try {
      expect(outcome).toHaveProperty('error')
      expect(String('error' in outcome ? outcome.error : '')).toContain('byte limit')
      expect(readChunk).not.toHaveBeenCalled()
    } finally {
      if ('snapshot' in outcome) await outcome.snapshot.cleanup()
    }
  })

  it('allocates a unique absolute output directory beneath the OS temp directory', async () => {
    const { file } = await fixture()
    const first = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file },
      compositor([{ page: 1, png: RED_PNG }]),
    )
    const second = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file },
      compositor([{ page: 1, png: BLUE_PNG }]),
    )
    if (!('images' in first) || !('images' in second)) throw new Error('expected success')
    roots.push(resolve(first.images[0], '..'), resolve(second.images[0], '..'))
    expect(resolve(first.images[0], '..')).not.toBe(resolve(second.images[0], '..'))
    expect(resolve(first.images[0], '..').startsWith(resolve(tmpdir()))).toBe(true)
  })

  it('refuses existing page collisions without touching user files', async () => {
    const { root, file } = await fixture()
    const output = join(root, 'pages')
    await mkdir(output)
    await writeFile(join(output, 'page-1.png'), 'user-owned')
    await writeFile(join(output, 'notes.txt'), 'keep')

    const response = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: output },
      compositor([{ page: 1, png: RED_PNG }]),
    )
    expectError(response, 'output_collision')
    expect(await readFile(join(output, 'page-1.png'), 'utf8')).toBe('user-owned')
    expect(await readFile(join(output, 'notes.txt'), 'utf8')).toBe('keep')
  })

  it('atomically reserves an output directory across concurrent requests', async () => {
    const { root, file } = await fixture()
    const output = join(root, 'pages')
    let release!: () => void
    const blocked = new Promise<void>((done) => (release = done))
    let entered = false
    const first = executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: output },
      {
        render: async () => {
          entered = true
          await blocked
          return [{ page: 1, png: RED_PNG }]
        },
      },
    )
    while (!entered) await new Promise((done) => setTimeout(done, 1))

    const second = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: output },
      compositor([{ page: 1, png: BLUE_PNG }]),
    )
    expectError(second, 'output_collision')
    release()
    expect(await first).toEqual({
      protocol_version: 1,
      images: [resolve(output, 'page-1.png')],
      count: 1,
    })
  })

  it.each([
    ['empty capture', [], 'malformed_capture'],
    ['missing page number', [{ page: 2, png: RED_PNG }], 'malformed_capture'],
    [
      'duplicate page number',
      [
        { page: 1, png: RED_PNG },
        { page: 1, png: BLUE_PNG },
      ],
      'malformed_capture',
    ],
    ['empty bytes', [{ page: 1, png: Buffer.alloc(0) }], 'malformed_capture'],
    ['non-PNG bytes', [{ page: 1, png: Buffer.from('not png') }], 'malformed_capture'],
  ])('rejects %s and leaves no partial output', async (_name, pages, code) => {
    const { root, file } = await fixture()
    const output = join(root, 'pages')
    const response = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: output },
      compositor(pages),
    )
    expectError(response, code)
    await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('maps renderer failure and timeout to stable errors and removes request artifacts', async () => {
    const { root, file } = await fixture()
    const crashedOutput = join(root, 'crashed')
    const crashed = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: crashedOutput },
      { render: async () => Promise.reject(new Error('render gone')) },
    )
    expectError(crashed, 'renderer_crash')
    await expect(readdir(crashedOutput)).rejects.toMatchObject({ code: 'ENOENT' })

    let aborted = false
    const timeoutOutput = join(root, 'timeout')
    const timedOut = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: timeoutOutput },
      {
        render: (_file, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              aborted = true
              reject(signal.reason)
            })
          }),
      },
      {
        timeoutMs: 250,
        createInputSnapshot: async (filePath) => ({ filePath, cleanup: async () => {} }),
      },
    )
    expectError(timedOut, 'render_timeout')
    expect(aborted).toBe(true)
    await expect(readdir(timeoutOutput)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('returns the timeout envelope even when an injected compositor ignores cancellation', async () => {
    const { root, file } = await fixture()
    const output = join(root, 'non-cooperative-timeout')
    const response = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: output },
      { render: async () => new Promise(() => {}) },
      { timeoutMs: 10 },
    )
    expectError(response, 'render_timeout')
    await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('starts the request deadline before a stalled pinned-input snapshot', async () => {
    const { root, file } = await fixture()
    const output = join(root, 'stalled-snapshot')
    const render = vi.fn(async () => [{ page: 1, png: RED_PNG }])
    let snapshotAborted = false

    const response = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: output },
      { render },
      {
        timeoutMs: 20,
        createInputSnapshot: (_filePath, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                snapshotAborted = true
                reject(signal.reason)
              },
              { once: true },
            )
          }),
      },
    )

    expectError(response, 'render_timeout')
    expect(snapshotAborted).toBe(true)
    expect(render).not.toHaveBeenCalled()
    await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('awaits late output acquisition before timing out and rolling back its ownership', async () => {
    const { root, file } = await fixture()
    const output = join(root, 'late-output-acquisition')
    let acquisitionStarted = false
    let acquisitionSettled = false

    const response = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: output },
      compositor([{ page: 1, png: RED_PNG }]),
      {
        timeoutMs: 100,
        createInputSnapshot: async (filePath) => ({ filePath, cleanup: async () => {} }),
        createOutputTransaction: (request) =>
          documentPageRenderInternals.createOutputTransaction(request, {
            createStageDir: async (path) => {
              acquisitionStarted = true
              await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 150))
              await mkdir(path)
              acquisitionSettled = true
            },
          }),
      },
    )

    expect(acquisitionStarted).toBe(true)
    expect(acquisitionSettled).toBe(true)
    expectError(response, 'render_timeout')
    await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('awaits late publication before timing out and rolling back every published page', async () => {
    const { root, file } = await fixture()
    const output = join(root, 'late-publication')
    let publicationStarted = false
    let publicationSettled = false

    const response = await executeDocumentPageRender(
      { protocol_version: 1, file_path: file, output_dir: output },
      compositor([{ page: 1, png: RED_PNG }]),
      {
        timeoutMs: 100,
        createInputSnapshot: async (filePath) => ({ filePath, cleanup: async () => {} }),
        publishPages: async (transaction, pages) => {
          publicationStarted = true
          await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 150))
          const images = await documentPageRenderInternals.publishPages(transaction, pages)
          publicationSettled = true
          return images
        },
      },
    )

    expect(publicationStarted).toBe(true)
    expect(publicationSettled).toBe(true)
    expectError(response, 'render_timeout')
    await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
