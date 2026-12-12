import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  decodeSheetImageBytes,
  MAX_SHEET_IMAGE_BYTES,
  SheetImageResourceStore,
  resolveSheetImageInput,
} from '../src/gateway/sheet-image-input'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4AWP4z8Dwn4Hh/38AD/kD/dtv74kAAAAASUVORK5CYII=',
  'base64',
)
const GIF = Buffer.from('R0lGODlhAgABAIAAAAAAAP///ywAAAAAAgABAAACAkQKADs=', 'base64')
const BROKEN_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00,
  0x02, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00,
  0xff, 0xd9,
])
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD4H8Q/8h/Uv+vmX/0M0UUV/ptkP/Ipwn/XuH/pKPAzr/kZ4r/r5P8A9KZ//9k=',
  'base64',
)
const PROGRESSIVE_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wgARCAABAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAVAQEBAAAAAAAAAAAAAAAAAAAFCP/aAAwDAQACEAMQAAABgYps/wD/xAAVEAEBAAAAAAAAAAAAAAAAAAAEM//aAAgBAQABBQJF/wD/xAAaEQAABwAAAAAAAAAAAAAAAAAAAQMENHKx/9oACAEDAQE/AXslWx6P/8QAGhEAAAcAAAAAAAAAAAAAAAAAAAEDBDRysf/aAAgBAgEBPwFhESqWD//EABcQAAMBAAAAAAAAAAAAAAAAAAABA3L/2gAIAQEABj8Cppn/xAAWEAADAAAAAAAAAAAAAAAAAAAAUfD/2gAIAQEAAT8hmM//2gAMAwEAAgADAAAAEAf/xAAWEQADAAAAAAAAAAAAAAAAAAAAUfD/2gAIAQMBAT8Qksf/xAAWEQADAAAAAAAAAAAAAAAAAAAAUfD/2gAIAQIBAT8Qiof/xAAWEAADAAAAAAAAAAAAAAAAAAAAUfD/2gAIAQEAAT8Qtuf/2Q==',
  'base64',
)

function gifWithCodes(codes: readonly number[], left = 0): Buffer {
  let bits = 0
  let bitCount = 0
  const encoded: number[] = []
  for (const code of codes) {
    bits |= code << bitCount
    bitCount += 3
    while (bitCount >= 8) {
      encoded.push(bits & 0xff)
      bits >>>= 8
      bitCount -= 8
    }
  }
  if (bitCount > 0) encoded.push(bits & 0xff)
  return Buffer.from([
    ...Buffer.from('GIF89a'),
    1,
    0,
    1,
    0,
    0x80,
    0,
    0,
    0,
    0,
    0,
    255,
    255,
    255,
    0x2c,
    left,
    0,
    0,
    0,
    1,
    0,
    1,
    0,
    0,
    2,
    encoded.length,
    ...encoded,
    0,
    0x3b,
  ])
}

function data(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
}

function readableFileSystem(bytes: Uint8Array, reads: string[] = []) {
  const identity = {
    isFile: true,
    isSymbolicLink: false,
    isReparsePoint: false,
    size: bytes.byteLength,
    device: '1',
    inode: '2',
  }
  return {
    lstatPath: async (path: string) => {
      reads.push(`stat:${path}`)
      return identity
    },
    realpathPath: async (path: string) => path,
    openFile: async (path: string) => ({
      stat: async () => identity,
      read: async () => {
        reads.push(`read:${path}`)
        return new Uint8Array(bytes)
      },
      close: async () => undefined,
    }),
  }
}

describe('sheet image input', () => {
  it.each([
    ['image/png', PNG],
    ['image/jpeg', JPEG],
    ['image/gif', GIF],
  ] as const)('sniffs and resolves a valid %s data URI', async (mime, bytes) => {
    const store = new SheetImageResourceStore()
    const resolved = await resolveSheetImageInput({ image: data(mime, bytes) }, store)
    expect(resolved).toMatchObject({ mimeType: mime, intrinsicWidth: 2, intrinsicHeight: 1 })
    expect(store.get(resolved.resourceId)?.bytes).toEqual(new Uint8Array(bytes))
  })

  it('loads percent-decoded absolute paths and canonical file URLs', async () => {
    const directory = join(tmpdir(), `cata sheet image ${randomUUID()}`)
    await mkdir(directory)
    const path = join(directory, 'two pixels.png')
    await writeFile(path, PNG)
    const fromPath = await resolveSheetImageInput({ content: path }, new SheetImageResourceStore())
    const fromUrl = await resolveSheetImageInput(
      { image: pathToFileURL(path).href },
      new SheetImageResourceStore(),
    )
    expect(fromPath).toMatchObject({ mimeType: 'image/png', intrinsicWidth: 2 })
    expect(fromUrl).toMatchObject({ mimeType: 'image/png', intrinsicWidth: 2 })
  })

  it('uses fileURLToPath semantics for Windows drive and permitted UNC URLs', async () => {
    const reads: string[] = []
    const options = {
      platform: 'win32' as const,
      fileSystem: readableFileSystem(PNG, reads),
    }
    await resolveSheetImageInput(
      { image: 'file:///C:/Images/two%20pixels.png' },
      new SheetImageResourceStore(),
      options,
    )
    await resolveSheetImageInput(
      { image: 'file://server/share/two%20pixels.png' },
      new SheetImageResourceStore(),
      options,
    )
    expect(reads).toEqual([
      'stat:C:\\Images\\two pixels.png',
      'read:C:\\Images\\two pixels.png',
      'stat:\\\\server\\share\\two pixels.png',
      'read:\\\\server\\share\\two pixels.png',
    ])
  })

  it('resolves POSIX absolute paths and file URLs but rejects non-local POSIX hosts', async () => {
    const reads: string[] = []
    const options = {
      platform: 'posix' as const,
      fileSystem: readableFileSystem(PNG, reads),
    }
    await resolveSheetImageInput(
      { image: '/tmp/two pixels.png' },
      new SheetImageResourceStore(),
      options,
    )
    await resolveSheetImageInput(
      { image: 'file:///tmp/two%20pixels.png' },
      new SheetImageResourceStore(),
      options,
    )
    expect(reads).toEqual([
      'stat:/tmp/two pixels.png',
      'read:/tmp/two pixels.png',
      'stat:/tmp/two pixels.png',
      'read:/tmp/two pixels.png',
    ])
    await expect(
      resolveSheetImageInput(
        { image: 'file://server/share/image.png' },
        new SheetImageResourceStore(),
        options,
      ),
    ).rejects.toThrow('file URL is invalid')
  })

  it('rejects missing and conflicting usable aliases but permits empty unused aliases', async () => {
    const store = new SheetImageResourceStore()
    await expect(resolveSheetImageInput({}, store)).rejects.toThrow('exactly one')
    await expect(
      resolveSheetImageInput(
        { image: data('image/png', PNG), content: data('image/png', PNG) },
        store,
      ),
    ).rejects.toThrow('exactly one')
    await expect(
      resolveSheetImageInput({ image: data('image/png', PNG), content: '' }, store),
    ).resolves.toMatchObject({ mimeType: 'image/png' })
  })

  it('treats image_id as the same local-path alias as image and content', async () => {
    const reads: string[] = []
    const resolved = await resolveSheetImageInput(
      { image_id: 'C:\\Images\\two pixels.png' },
      new SheetImageResourceStore(),
      {
        platform: 'win32',
        fileSystem: readableFileSystem(PNG, reads),
      },
    )
    expect(resolved).toMatchObject({ mimeType: 'image/png', intrinsicWidth: 2 })
    expect(reads).toEqual(['stat:C:\\Images\\two pixels.png', 'read:C:\\Images\\two pixels.png'])
  })

  it.each([
    ['naked base64', PNG.toString('base64')],
    ['relative', 'images/a.png'],
    ['http', 'https://example.test/a.png'],
    ['traversal path', 'C:\\safe\\..\\secret.png'],
    ['traversal URL', 'file:///C:/safe/%2e%2e/secret.png'],
    ['Windows device path', '\\\\?\\C:\\safe\\image.png'],
    ['Windows device alias', '\\\\.\\C:\\safe\\image.png'],
    ['Windows alternate stream', 'C:\\safe\\image.png:payload.png'],
    ['Windows CON segment', 'C:\\safe\\CON.png'],
    ['Windows NUL segment with extension', 'C:\\safe\\nul.txt.png'],
    ['Windows CLOCK$ segment', 'C:\\safe\\CLOCK$.png'],
    ['Windows COM device segment', 'C:\\safe\\COM1.jpg'],
    ['Windows LPT device segment', 'C:\\safe\\LPT9.gif'],
    ['Windows trailing-dot segment', 'C:\\safe.\\image.png'],
    ['Windows trailing-space segment', 'C:\\safe \\image.png'],
    ['unsupported data URI', data('image/webp', PNG)],
  ])('rejects %s sources before reading', async (_name, source) => {
    let reads = 0
    await expect(
      resolveSheetImageInput({ image: source }, new SheetImageResourceStore(), {
        platform: 'win32',
        fileSystem: {
          lstatPath: async () => {
            reads += 1
            return {
              isFile: true,
              isSymbolicLink: false,
              isReparsePoint: false,
              size: PNG.byteLength,
            }
          },
          realpathPath: async (path) => path,
          openFile: async () => {
            reads += 1
            throw new Error('must not open')
          },
        },
      }),
    ).rejects.toThrow()
    expect(reads).toBe(0)
  })

  it('rejects symlinks and Windows reparse points before opening the file', async () => {
    const openFile = vi.fn()
    for (const identity of [
      { isFile: true, isSymbolicLink: true, isReparsePoint: false, size: PNG.byteLength },
      { isFile: true, isSymbolicLink: false, isReparsePoint: true, size: PNG.byteLength },
    ]) {
      await expect(
        resolveSheetImageInput({ image: 'C:\\safe\\image.png' }, new SheetImageResourceStore(), {
          platform: 'win32',
          fileSystem: {
            lstatPath: async () => identity,
            realpathPath: async (path) => path,
            openFile,
          },
        }),
      ).rejects.toThrow(/symbolic|reparse/)
    }
    expect(openFile).not.toHaveBeenCalled()
  })

  it('reads from one handle and rejects a controllable TOCTOU identity change', async () => {
    const read = vi.fn(async () => new Uint8Array(PNG))
    const close = vi.fn(async () => undefined)
    let stats = 0
    await expect(
      resolveSheetImageInput({ image: '/safe/image.png' }, new SheetImageResourceStore(), {
        platform: 'posix',
        fileSystem: {
          lstatPath: async () => ({
            isFile: true,
            isSymbolicLink: false,
            isReparsePoint: false,
            size: PNG.byteLength,
            device: '1',
            inode: '2',
          }),
          realpathPath: async (path) => path,
          openFile: async () => ({
            stat: async () => ({
              isFile: true,
              isSymbolicLink: false,
              isReparsePoint: false,
              size: stats++ === 0 ? PNG.byteLength : PNG.byteLength + 1,
              device: '1',
              inode: '2',
            }),
            read,
            close,
          }),
        },
      }),
    ).rejects.toThrow('changed while it was read')
    expect(read).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('rejects inaccessible files, directories, byte oversize, magic spoofing, and truncation', async () => {
    await expect(
      resolveSheetImageInput({ image: 'C:\\missing.png' }, new SheetImageResourceStore(), {
        platform: 'win32',
        fileSystem: {
          lstatPath: async () => null,
          realpathPath: async (path) => path,
          openFile: async () => {
            throw new Error('must not open')
          },
        },
      }),
    ).rejects.toThrow('not accessible')
    await expect(
      resolveSheetImageInput({ image: 'C:\\directory.png' }, new SheetImageResourceStore(), {
        platform: 'win32',
        fileSystem: {
          lstatPath: async () => ({
            isFile: false,
            isSymbolicLink: false,
            isReparsePoint: false,
            size: 0,
          }),
          realpathPath: async (path) => path,
          openFile: async () => {
            throw new Error('must not open')
          },
        },
      }),
    ).rejects.toThrow('not accessible')
    await expect(
      resolveSheetImageInput({ image: 'C:\\huge.png' }, new SheetImageResourceStore(), {
        platform: 'win32',
        fileSystem: {
          lstatPath: async () => ({
            isFile: true,
            isSymbolicLink: false,
            isReparsePoint: false,
            size: MAX_SHEET_IMAGE_BYTES + 1,
          }),
          realpathPath: async (path) => path,
          openFile: async () => {
            throw new Error('must not open')
          },
        },
      }),
    ).rejects.toThrow('byte limit')
    await expect(
      resolveSheetImageInput({ image: data('image/jpeg', PNG) }, new SheetImageResourceStore()),
    ).rejects.toThrow('does not match')
    await expect(
      resolveSheetImageInput(
        { image: data('image/png', PNG.subarray(0, 24)) },
        new SheetImageResourceStore(),
      ),
    ).rejects.toThrow('malformed')
  })

  it('fully validates PNG chunks, CRCs, and required image data before storing', async () => {
    const badCrc = Buffer.from(PNG)
    badCrc[badCrc.length - 5] = badCrc[badCrc.length - 5]! ^ 0xff
    const withoutIdat = Buffer.concat([PNG.subarray(0, 33), PNG.subarray(PNG.length - 12)])
    const duplicateIhdr = Buffer.concat([
      PNG.subarray(0, 33),
      PNG.subarray(8, 33),
      PNG.subarray(33),
    ])
    for (const malformed of [badCrc, withoutIdat, duplicateIhdr]) {
      const store = new SheetImageResourceStore()
      await expect(
        resolveSheetImageInput({ image: data('image/png', malformed) }, store),
      ).rejects.toThrow('malformed PNG')
      expect(store.entries()).toEqual([])
    }
  })

  it('rejects truncated GIF blocks and JPEG scans before storing', () => {
    expect(() => decodeSheetImageBytes(GIF.subarray(0, GIF.length - 2))).toThrow('malformed GIF')
    expect(() => decodeSheetImageBytes(JPEG.subarray(0, JPEG.length - 3))).toThrow('malformed JPEG')
  })

  it('requires a structurally complete GIF image descriptor and LZW data stream', () => {
    const headerPaletteAndTrailer = Buffer.concat([GIF.subarray(0, 19), Buffer.from([0x3b])])
    const brokenSubBlock = Buffer.from(GIF)
    brokenSubBlock[30] = 0x7f
    expect(() => decodeSheetImageBytes(headerPaletteAndTrailer)).toThrow('malformed GIF')
    expect(() => decodeSheetImageBytes(brokenSubBlock)).toThrow('malformed GIF')
  })

  it('requires exactly one JPEG frame and a complete scan before EOI', () => {
    const noScan = Buffer.concat([BROKEN_JPEG.subarray(0, 21), Buffer.from([0xff, 0xd9])])
    const duplicateSof = Buffer.concat([
      BROKEN_JPEG.subarray(0, 21),
      BROKEN_JPEG.subarray(8, 21),
      BROKEN_JPEG.subarray(21),
    ])
    expect(() => decodeSheetImageBytes(noScan)).toThrow('malformed JPEG')
    expect(() => decodeSheetImageBytes(duplicateSof)).toThrow('malformed JPEG')
  })

  it('rejects GIF LZW output beyond the frame and frames outside the logical canvas', () => {
    expect(() => decodeSheetImageBytes(gifWithCodes([4, 0, 0, 5]))).toThrow('malformed GIF')
    expect(() => decodeSheetImageBytes(gifWithCodes([4, 0, 5], 1))).toThrow('malformed GIF')
  })

  it('rejects a Pillow-invalid synthetic JPEG and decodes real baseline and progressive files', () => {
    expect(() => decodeSheetImageBytes(BROKEN_JPEG)).toThrow('malformed JPEG')
    expect(decodeSheetImageBytes(JPEG)).toMatchObject({ intrinsicWidth: 2, intrinsicHeight: 1 })
    expect(decodeSheetImageBytes(PROGRESSIVE_JPEG)).toMatchObject({
      intrinsicWidth: 2,
      intrinsicHeight: 1,
    })
  })

  it('enforces dimension and pixel caps from the trusted image header', async () => {
    const bomb = Buffer.from(PNG)
    bomb.writeUInt32BE(100_000, 16)
    bomb.writeUInt32BE(100_000, 20)
    await expect(
      resolveSheetImageInput({ image: data('image/png', bomb) }, new SheetImageResourceStore()),
    ).rejects.toThrow('dimension')
  })

  it.each([
    [{}, { width: 2, height: 1 }],
    [
      { width: 0, height: 0 },
      { width: 2, height: 1 },
    ],
    [{ width: 5 }, { width: 5, height: 3 }],
    [{ height: 5 }, { width: 10, height: 5 }],
    [
      { width: 5, height: 7 },
      { width: 5, height: 7 },
    ],
  ] as const)('resolves output dimensions deterministically', async (dimensions, expected) => {
    const resolved = await resolveSheetImageInput(
      { image: data('image/png', PNG), ...dimensions },
      new SheetImageResourceStore(),
    )
    expect({ width: resolved.width, height: resolved.height }).toEqual(expected)
  })

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid requested dimension %s',
    async (width) => {
      await expect(
        resolveSheetImageInput(
          { image: data('image/png', PNG), width },
          new SheetImageResourceStore(),
        ),
      ).rejects.toThrow('dimension')
    },
  )

  it('enforces total/count caps and deduplicates identical bytes without charging twice', async () => {
    const store = new SheetImageResourceStore({ maxResources: 1, maxTotalBytes: PNG.byteLength })
    const first = await resolveSheetImageInput({ image: data('image/png', PNG) }, store)
    const duplicate = await resolveSheetImageInput({ content: data('image/png', PNG) }, store)
    expect(duplicate.resourceId).toBe(first.resourceId)
    await expect(resolveSheetImageInput({ image: data('image/gif', GIF) }, store)).rejects.toThrow(
      'resource',
    )
  })
})
