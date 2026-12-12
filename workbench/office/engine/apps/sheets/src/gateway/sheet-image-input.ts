import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { extname, posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import jpeg from 'jpeg-js'
import { GifReader } from 'omggif'
import { PNG } from 'pngjs'

export const MAX_SHEET_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_SHEET_IMAGE_DIMENSION = 32_768
export const MAX_SHEET_IMAGE_PIXELS = 40_000_000
export const MAX_SHEET_IMAGE_RESOURCES = 100
export const MAX_SHEET_IMAGE_VISUALS = 100
export const MAX_SHEET_IMAGE_TOTAL_BYTES = 100 * 1024 * 1024

export type SheetImageMime = 'image/png' | 'image/jpeg' | 'image/gif'

export interface SheetImageResource {
  readonly id: string
  readonly mimeType: SheetImageMime
  readonly bytes: Uint8Array
  readonly intrinsicWidth: number
  readonly intrinsicHeight: number
}

export interface ResolvedSheetImage extends SheetImageResource {
  readonly resourceId: string
  readonly width: number
  readonly height: number
}

export interface SheetImageInput {
  readonly image?: unknown
  readonly content?: unknown
  readonly image_id?: unknown
  readonly width?: unknown
  readonly height?: unknown
}

interface ImageInputLimits {
  readonly maxResources?: number | undefined
  readonly maxTotalBytes?: number | undefined
}

export class SheetImageResourceStore {
  private readonly resources = new Map<string, SheetImageResource>()
  private readonly maxResources: number
  private readonly maxTotalBytes: number
  private readonly insertionLog: string[] = []
  private totalBytes = 0

  constructor(limits: ImageInputLimits = {}, initial: readonly SheetImageResource[] = []) {
    this.maxResources = limits.maxResources ?? MAX_SHEET_IMAGE_RESOURCES
    this.maxTotalBytes = limits.maxTotalBytes ?? MAX_SHEET_IMAGE_TOTAL_BYTES
    for (const resource of initial) this.install(resource)
  }

  get(id: string): SheetImageResource | undefined {
    const resource = this.resources.get(id)
    return resource === undefined
      ? undefined
      : { ...resource, bytes: new Uint8Array(resource.bytes) }
  }

  entries(): readonly SheetImageResource[] {
    return [...this.resources.values()].map((resource) => ({
      ...resource,
      bytes: new Uint8Array(resource.bytes),
    }))
  }

  install(resource: SheetImageResource): SheetImageResource {
    const current = this.resources.get(resource.id)
    if (current !== undefined) {
      if (!sameResource(current, resource)) {
        throw new Error(`sheet image resource identity collision: ${resource.id}`)
      }
      return this.get(resource.id)!
    }
    if (this.resources.size >= this.maxResources) {
      throw new Error('sheet image resource count limit exceeded')
    }
    if (this.totalBytes + resource.bytes.byteLength > this.maxTotalBytes) {
      throw new Error('sheet image resource byte limit exceeded')
    }
    const stored = { ...resource, bytes: new Uint8Array(resource.bytes) }
    this.resources.set(resource.id, stored)
    this.insertionLog.push(resource.id)
    this.totalBytes += stored.bytes.byteLength
    return this.get(resource.id)!
  }

  clone(): SheetImageResourceStore {
    return new SheetImageResourceStore(
      { maxResources: this.maxResources, maxTotalBytes: this.maxTotalBytes },
      this.entries(),
    )
  }

  checkpoint(): number {
    return this.insertionLog.length
  }

  rollback(checkpoint: number): void {
    if (
      !Number.isSafeInteger(checkpoint) ||
      checkpoint < 0 ||
      checkpoint > this.insertionLog.length
    ) {
      throw new Error('invalid sheet image resource checkpoint')
    }
    while (this.insertionLog.length > checkpoint) {
      const id = this.insertionLog.pop()!
      const resource = this.resources.get(id)
      if (resource === undefined) throw new Error('sheet image resource checkpoint is inconsistent')
      this.resources.delete(id)
      this.totalBytes -= resource.bytes.byteLength
    }
  }

  clear(): void {
    this.resources.clear()
    this.insertionLog.length = 0
    this.totalBytes = 0
  }
}

export interface SheetImageIo {
  readonly platform?: 'win32' | 'posix' | undefined
  readonly fileSystem?: SheetImageFileSystem | undefined
}

export interface SheetImageFileIdentity {
  readonly isFile: boolean
  readonly isSymbolicLink: boolean
  readonly isReparsePoint: boolean
  readonly size: number
  readonly device?: string | undefined
  readonly inode?: string | undefined
}

export interface SheetImageFileHandle {
  stat(): Promise<SheetImageFileIdentity>
  read(maxBytes: number): Promise<Uint8Array>
  close(): Promise<void>
}

export interface SheetImageFileSystem {
  lstatPath(path: string): Promise<SheetImageFileIdentity | null>
  realpathPath(path: string): Promise<string>
  openFile(path: string): Promise<SheetImageFileHandle>
}

export async function resolveSheetImageInput(
  input: SheetImageInput,
  store: SheetImageResourceStore,
  io: SheetImageIo = {},
): Promise<ResolvedSheetImage> {
  const usable = [
    ['image', input.image],
    ['content', input.content],
    ['image_id', input.image_id],
  ].filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0,
  )
  if (usable.length !== 1) throw new Error('sheet image input requires exactly one usable source')
  for (const value of [input.image, input.content, input.image_id]) {
    if (value !== undefined && typeof value !== 'string') {
      throw new Error('sheet image source aliases must be strings')
    }
  }

  const [, source] = usable[0]!
  const resource = await loadTrustedImage(source, io)
  const width = requestedDimension(input.width)
  const height = requestedDimension(input.height)
  const output = outputDimensions(resource.intrinsicWidth, resource.intrinsicHeight, width, height)
  const installed = store.install(resource)
  return {
    ...installed,
    resourceId: installed.id,
    width: output.width,
    height: output.height,
  }
}

async function loadTrustedImage(source: string, io: SheetImageIo): Promise<SheetImageResource> {
  const platform = io.platform ?? (process.platform === 'win32' ? 'win32' : 'posix')
  const dataUri = /^data:(image\/(?:png|jpeg|gif));base64,([A-Za-z0-9+/=]+)$/.exec(source)
  if (dataUri !== null) {
    return decodeSheetImageBytes(strictBase64(dataUri[2]!), dataUri[1] as SheetImageMime)
  }
  if (/^data:/i.test(source)) throw new Error('unsupported sheet image data URI')
  const windowsDrivePath = platform === 'win32' && /^[a-z]:[\\/]/i.test(source)
  if (/^[a-z][a-z0-9+.-]*:/i.test(source) && !/^file:\/\//i.test(source) && !windowsDrivePath) {
    throw new Error('sheet image source must be a local file')
  }
  if (hasTraversalSegment(source)) throw new Error('sheet image path traversal is not allowed')

  let path = source
  if (/^file:\/\//i.test(source)) {
    let parsed: URL
    try {
      parsed = new URL(source)
      if (
        parsed.protocol !== 'file:' ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash
      ) {
        throw new Error('non-canonical')
      }
      if (platform !== 'win32' && parsed.hostname !== '') throw new Error('UNC is Windows-only')
      path = fileURLToPath(parsed, { windows: platform === 'win32' })
    } catch {
      throw new Error('sheet image file URL is invalid')
    }
  }
  const pathApi = platform === 'win32' ? win32 : posix
  if (path.includes('\0')) throw new Error('sheet image path contains a null byte')
  if (platform === 'win32') {
    assertSafeWindowsImagePath(path)
  }
  if (!pathApi.isAbsolute(path)) throw new Error('sheet image file path must be absolute')
  if (hasTraversalSegment(path)) throw new Error('sheet image path traversal is not allowed')
  path = pathApi.resolve(path)
  if (platform === 'win32' && path.startsWith('\\\\')) {
    const segments = path.slice(2).split('\\').filter(Boolean)
    if (segments.length < 3)
      throw new Error('sheet image UNC path must include host, share, and file')
  }
  const extension = extname(path).toLowerCase()
  if (!['.png', '.jpg', '.jpeg', '.gif'].includes(extension)) {
    throw new Error('unsupported sheet image file extension')
  }

  const fileSystem = io.fileSystem ?? nodeFileSystem
  const info = await fileSystem.lstatPath(path)
  if (info === null || !info.isFile) throw new Error('sheet image file is not accessible')
  if (info.isSymbolicLink || info.isReparsePoint) {
    throw new Error('sheet image symbolic links and reparse points are not allowed')
  }
  if (!Number.isSafeInteger(info.size) || info.size < 1 || info.size > MAX_SHEET_IMAGE_BYTES) {
    throw new Error('sheet image file exceeds the byte limit')
  }
  const canonicalPath = await fileSystem.realpathPath(path).catch(() => '')
  if (canonicalPath === '' || !sameCanonicalPath(path, canonicalPath, platform)) {
    throw new Error('sheet image symbolic links and reparse points are not allowed')
  }
  const handle = await fileSystem.openFile(path).catch(() => undefined)
  if (handle === undefined) throw new Error('sheet image file is not accessible')
  let bytes: Uint8Array
  try {
    const before = await handle.stat()
    assertSameFileIdentity(info, before)
    bytes = new Uint8Array(await handle.read(before.size + 1))
    const after = await handle.stat()
    assertSameFileIdentity(before, after)
    if (bytes.byteLength !== before.size) {
      throw new Error('sheet image file changed while it was read')
    }
  } finally {
    await handle.close()
  }
  const decoded = decodeSheetImageBytes(bytes)
  const expected =
    extension === '.png' ? 'image/png' : extension === '.gif' ? 'image/gif' : 'image/jpeg'
  if (decoded.mimeType !== expected)
    throw new Error('sheet image extension does not match its bytes')
  return decoded
}

const WINDOWS_DEVICE_SEGMENT = /^(?:CON|PRN|AUX|NUL|CLOCK\$|COM[1-9]|LPT[1-9])(?:\..*)?$/i

function assertSafeWindowsImagePath(path: string): void {
  if (/^\\\\[?.]\\/.test(path)) throw new Error('Windows device image paths are not allowed')
  const withoutRoot = /^[a-z]:/i.test(path)
    ? path.slice(2)
    : path.startsWith('\\\\')
      ? path.slice(2)
      : path
  if (withoutRoot.includes(':')) throw new Error('Windows alternate data streams are not allowed')
  for (const segment of withoutRoot.split(/[\\/]/).filter(Boolean)) {
    if (/[. ]$/.test(segment)) {
      throw new Error('Windows image path segments cannot end in a dot or space')
    }
    if (WINDOWS_DEVICE_SEGMENT.test(segment)) {
      throw new Error('Windows device image path segments are not allowed')
    }
  }
}

function sameCanonicalPath(path: string, canonical: string, platform: 'win32' | 'posix'): boolean {
  return platform === 'win32'
    ? win32.normalize(path).toLocaleLowerCase('en-US') ===
        win32.normalize(canonical).toLocaleLowerCase('en-US')
    : posix.normalize(path) === posix.normalize(canonical)
}

function assertSameFileIdentity(
  expected: SheetImageFileIdentity,
  actual: SheetImageFileIdentity,
): void {
  if (
    !actual.isFile ||
    actual.isSymbolicLink ||
    actual.isReparsePoint ||
    expected.size !== actual.size ||
    (expected.device !== undefined && actual.device !== expected.device) ||
    (expected.inode !== undefined && actual.inode !== expected.inode)
  ) {
    throw new Error('sheet image file changed while it was read')
  }
}

const nodeFileSystem: SheetImageFileSystem = {
  lstatPath: async (path) => {
    const info = await lstat(path, { bigint: true }).catch(() => null)
    return info === null
      ? null
      : {
          isFile: info.isFile(),
          isSymbolicLink: info.isSymbolicLink(),
          isReparsePoint: info.isSymbolicLink(),
          size: Number(info.size),
          device: String(info.dev),
          inode: String(info.ino),
        }
  },
  realpathPath: realpath,
  openFile: async (path) => {
    const handle = await open(path, 'r')
    const identity = async (): Promise<SheetImageFileIdentity> => {
      const info = await handle.stat({ bigint: true })
      return {
        isFile: info.isFile(),
        isSymbolicLink: info.isSymbolicLink(),
        isReparsePoint: info.isSymbolicLink(),
        size: Number(info.size),
        device: String(info.dev),
        inode: String(info.ino),
      }
    }
    return {
      stat: identity,
      read: async (maxBytes) => {
        const bytes = Buffer.allocUnsafe(maxBytes)
        let offset = 0
        while (offset < maxBytes) {
          const { bytesRead } = await handle.read(bytes, offset, maxBytes - offset, offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        return new Uint8Array(bytes.subarray(0, offset))
      },
      close: async () => handle.close(),
    }
  },
}

function strictBase64(value: string): Uint8Array {
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error('sheet image data URI has malformed base64')
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value)
    throw new Error('sheet image data URI has malformed base64')
  if (bytes.byteLength > MAX_SHEET_IMAGE_BYTES)
    throw new Error('sheet image exceeds the byte limit')
  return new Uint8Array(bytes)
}

export function decodeSheetImageBytes(
  bytes: Uint8Array,
  declared?: SheetImageMime,
): SheetImageResource {
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_SHEET_IMAGE_BYTES) {
    throw new Error('sheet image exceeds the byte limit')
  }
  const sniffed = sniffMime(bytes)
  if (sniffed === null) throw new Error('unsupported or malformed sheet image')
  if (declared !== undefined && declared !== sniffed) {
    throw new Error('declared sheet image MIME does not match its bytes')
  }
  const dimensions = intrinsicDimensions(bytes, sniffed)
  assertSafeDimensions(dimensions.width, dimensions.height)
  const digest = createHash('sha256').update(bytes).digest('hex')
  return {
    id: `sheet-image:sha256:${digest}`,
    mimeType: sniffed,
    bytes: new Uint8Array(bytes),
    intrinsicWidth: dimensions.width,
    intrinsicHeight: dimensions.height,
  }
}

function sniffMime(bytes: Uint8Array): SheetImageMime | null {
  const png = [137, 80, 78, 71, 13, 10, 26, 10]
  if (bytes.byteLength >= 8 && png.every((value, index) => bytes[index] === value)) {
    return 'image/png'
  }
  if (bytes.byteLength >= 6 && String.fromCharCode(...bytes.subarray(0, 6)).match(/^GIF8[79]a$/)) {
    return 'image/gif'
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  return null
}

function intrinsicDimensions(bytes: Uint8Array, mime: SheetImageMime) {
  if (mime === 'image/png') return pngDimensions(bytes)
  if (mime === 'image/gif') return gifDimensions(bytes)
  return jpegDimensions(bytes)
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.byteLength < 45) throw new Error('malformed PNG image')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let width = 0
  let height = 0
  let sawIhdr = false
  let sawIdat = false
  let endedIdat = false
  let sawIend = false
  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset)
    if (length > MAX_SHEET_IMAGE_BYTES || offset + 12 + length > bytes.byteLength) {
      throw new Error('malformed PNG image')
    }
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    if (!/^[A-Za-z]{4}$/.test(type)) throw new Error('malformed PNG image')
    if (offset === 8 && (type !== 'IHDR' || length !== 13)) throw new Error('malformed PNG image')
    if (type === 'IHDR') {
      if (sawIhdr || offset !== 8 || length !== 13) throw new Error('malformed PNG image')
      sawIhdr = true
      width = view.getUint32(offset + 8)
      height = view.getUint32(offset + 12)
      assertSafeDimensions(width, height)
    } else if (type === 'IDAT') {
      if (!sawIhdr || endedIdat || length === 0) throw new Error('malformed PNG image')
      sawIdat = true
    } else if (sawIdat && type !== 'IEND') {
      endedIdat = true
    }
    const crcStart = offset + 4
    const crcEnd = offset + 8 + length
    if (crc32(bytes.subarray(crcStart, crcEnd)) !== view.getUint32(crcEnd)) {
      throw new Error('malformed PNG image')
    }
    offset += 12 + length
    if (type === 'IEND') {
      if (length !== 0 || !sawIdat || offset !== bytes.byteLength) {
        throw new Error('malformed PNG image')
      }
      sawIend = true
      break
    }
  }
  if (!sawIhdr || !sawIdat || !sawIend || width === 0 || height === 0) {
    throw new Error('malformed PNG image')
  }
  try {
    const decoded = PNG.sync.read(Buffer.from(bytes), { skipRescale: true })
    if (decoded.width !== width || decoded.height !== height) throw new Error('dimension mismatch')
  } catch {
    throw new Error('malformed PNG image')
  }
  return { width, height }
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function gifDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.byteLength < 14) throw new Error('malformed GIF image')
  const width = bytes[6]! | (bytes[7]! << 8)
  const height = bytes[8]! | (bytes[9]! << 8)
  if (width === 0 || height === 0) throw new Error('malformed GIF image')
  assertSafeDimensions(width, height)
  let offset = 13
  const packed = bytes[10]!
  if ((packed & 0x80) !== 0) offset += 3 * (1 << ((packed & 0x07) + 1))
  if (offset > bytes.byteLength) throw new Error('malformed GIF image')
  let images = 0
  let decodedFramePixels = 0
  while (offset < bytes.byteLength) {
    const introducer = bytes[offset++]
    if (introducer === 0x3b) {
      if (images === 0 || offset !== bytes.byteLength) throw new Error('malformed GIF image')
      assertGifDecodes(bytes, width, height, images)
      return { width, height }
    }
    if (introducer === 0x21) {
      if (offset >= bytes.byteLength) throw new Error('malformed GIF image')
      offset += 1
      offset = skipGifSubBlocks(bytes, offset).offset
      continue
    }
    if (introducer !== 0x2c || offset + 9 > bytes.byteLength) {
      throw new Error('malformed GIF image')
    }
    const imageX = bytes[offset]! | (bytes[offset + 1]! << 8)
    const imageY = bytes[offset + 2]! | (bytes[offset + 3]! << 8)
    const imageWidth = bytes[offset + 4]! | (bytes[offset + 5]! << 8)
    const imageHeight = bytes[offset + 6]! | (bytes[offset + 7]! << 8)
    const imagePacked = bytes[offset + 8]!
    offset += 9
    if (imageWidth === 0 || imageHeight === 0) throw new Error('malformed GIF image')
    assertSafeDimensions(imageWidth, imageHeight)
    if (imageX + imageWidth > width || imageY + imageHeight > height) {
      throw new Error('malformed GIF image')
    }
    decodedFramePixels += imageWidth * imageHeight
    if (decodedFramePixels > MAX_SHEET_IMAGE_PIXELS) throw new Error('malformed GIF image')
    if ((imagePacked & 0x80) !== 0) offset += 3 * (1 << ((imagePacked & 0x07) + 1))
    if (offset >= bytes.byteLength) throw new Error('malformed GIF image')
    const minimumCodeSize = bytes[offset++]!
    const blocks = skipGifSubBlocks(bytes, offset, true)
    validateGifLzw(blocks.data, minimumCodeSize, imageWidth * imageHeight)
    offset = blocks.offset
    images += 1
  }
  throw new Error('malformed GIF image')
}

function skipGifSubBlocks(
  bytes: Uint8Array,
  from: number,
  collect = false,
): { offset: number; data: Uint8Array } {
  let offset = from
  const chunks: Uint8Array[] = []
  let total = 0
  while (offset < bytes.byteLength) {
    const size = bytes[offset++]!
    if (size === 0) {
      const data = collect ? new Uint8Array(total) : new Uint8Array()
      if (collect) {
        let target = 0
        for (const chunk of chunks) {
          data.set(chunk, target)
          target += chunk.byteLength
        }
      }
      return { offset, data }
    }
    if (offset + size > bytes.byteLength) throw new Error('malformed GIF image')
    if (collect) {
      chunks.push(bytes.subarray(offset, offset + size))
      total += size
      if (total > MAX_SHEET_IMAGE_BYTES) throw new Error('malformed GIF image')
    }
    offset += size
  }
  throw new Error('malformed GIF image')
}

function validateGifLzw(data: Uint8Array, minimumCodeSize: number, expectedPixels: number): void {
  if (minimumCodeSize < 2 || minimumCodeSize > 8 || data.byteLength === 0) {
    throw new Error('malformed GIF image')
  }
  const clearCode = 1 << minimumCodeSize
  const endCode = clearCode + 1
  let codeSize = minimumCodeSize + 1
  let nextCode = endCode + 1
  let bitOffset = 0
  let previousCode = -1
  const dictionary = new Int32Array(4096)
  const dictionaryEntryPresent = new Uint8Array(4096)
  let outputPixels = 0
  let ended = false
  let steps = 0
  const stepBudget = expectedPixels * 4 + data.byteLength * 8 + 4096
  const reset = () => {
    dictionaryEntryPresent.fill(0)
    codeSize = minimumCodeSize + 1
    nextCode = endCode + 1
    previousCode = -1
  }
  reset()
  while (bitOffset + codeSize <= data.byteLength * 8) {
    if (++steps > stepBudget) throw new Error('malformed GIF image')
    let code = 0
    for (let bit = 0; bit < codeSize; bit += 1) {
      code |= ((data[(bitOffset + bit) >> 3]! >> ((bitOffset + bit) & 7)) & 1) << bit
    }
    bitOffset += codeSize
    if (code === clearCode) {
      reset()
      continue
    }
    if (code === endCode) {
      ended = true
      break
    }
    if (code > nextCode || (code === nextCode && previousCode < 0)) {
      throw new Error('malformed GIF image')
    }
    const chaseCode = code < nextCode ? code : previousCode
    if (chaseCode === endCode || chaseCode < 0) throw new Error('malformed GIF image')
    let chaseLength = 0
    let chase = chaseCode
    while (chase > clearCode) {
      if (++steps > stepBudget || chase >= nextCode || dictionaryEntryPresent[chase] === 0) {
        throw new Error('malformed GIF image')
      }
      chase = dictionary[chase]! >>> 8
      chaseLength += 1
    }
    if (chase >= clearCode) throw new Error('malformed GIF image')
    const emittedPixels = 1 + chaseLength + (chaseCode === code ? 0 : 1)
    outputPixels += emittedPixels
    if (outputPixels > expectedPixels) throw new Error('malformed GIF image')
    if (previousCode >= 0 && nextCode < 4096) {
      dictionary[nextCode] = (previousCode << 8) | chase
      dictionaryEntryPresent[nextCode] = 1
      nextCode += 1
      if (nextCode === 1 << codeSize && codeSize < 12) codeSize += 1
    }
    previousCode = code
  }
  if (!ended || outputPixels !== expectedPixels) throw new Error('malformed GIF image')
}

function assertGifDecodes(
  bytes: Uint8Array,
  expectedWidth: number,
  expectedHeight: number,
  expectedFrames: number,
): void {
  try {
    const reader = new GifReader(bytes)
    if (
      reader.width !== expectedWidth ||
      reader.height !== expectedHeight ||
      reader.numFrames() !== expectedFrames
    ) {
      throw new Error('dimension mismatch')
    }
    const pixels = new Uint8Array(expectedWidth * expectedHeight * 4)
    for (let frameIndex = 0; frameIndex < expectedFrames; frameIndex += 1) {
      const frame = reader.frameInfo(frameIndex)
      if (
        frame.width < 1 ||
        frame.height < 1 ||
        frame.x < 0 ||
        frame.y < 0 ||
        frame.x + frame.width > expectedWidth ||
        frame.y + frame.height > expectedHeight
      ) {
        throw new Error('frame outside logical canvas')
      }
      pixels.fill(0)
      reader.decodeAndBlitFrameRGBA(frameIndex, pixels)
      if (pixels.byteLength !== expectedWidth * expectedHeight * 4) {
        throw new Error('decoded pixel count mismatch')
      }
    }
  } catch {
    throw new Error('malformed GIF image')
  }
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.byteLength < 16 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) {
    throw new Error('malformed JPEG image')
  }
  let offset = 2
  let dimensions: { width: number; height: number } | undefined
  let sawScan = false
  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) throw new Error('malformed JPEG image')
    while (bytes[offset] === 0xff) offset += 1
    const marker = bytes[offset]!
    offset += 1
    if (
      marker === 0xd8 ||
      marker === 0x00 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      throw new Error('malformed JPEG image')
    }
    if (marker === 0xd9) {
      if (offset !== bytes.byteLength || dimensions === undefined || !sawScan) {
        throw new Error('malformed JPEG image')
      }
      assertJpegDecodes(bytes, dimensions)
      return dimensions
    }
    if (offset + 2 > bytes.byteLength) throw new Error('malformed JPEG image')
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!
    if (length < 2 || offset + length > bytes.byteLength) throw new Error('malformed JPEG image')
    if (isJpegSof(marker)) {
      if (dimensions !== undefined || length < 8 || length !== 8 + 3 * bytes[offset + 7]!) {
        throw new Error('malformed JPEG image')
      }
      dimensions = {
        height: (bytes[offset + 3]! << 8) | bytes[offset + 4]!,
        width: (bytes[offset + 5]! << 8) | bytes[offset + 6]!,
      }
      assertSafeDimensions(dimensions.width, dimensions.height)
    }
    if (marker === 0xda) {
      if (dimensions === undefined || length < 6 || length !== 6 + 2 * bytes[offset + 2]!) {
        throw new Error('malformed JPEG image')
      }
      sawScan = true
      offset += length
      while (offset < bytes.byteLength) {
        if (bytes[offset] !== 0xff) {
          offset += 1
          continue
        }
        const following = bytes[offset + 1]
        if (
          following === 0x00 ||
          (following !== undefined && following >= 0xd0 && following <= 0xd7)
        ) {
          offset += 2
          continue
        }
        break
      }
      continue
    }
    offset += length
  }
  throw new Error('malformed JPEG image')
}

function assertJpegDecodes(bytes: Uint8Array, expected: { width: number; height: number }): void {
  try {
    const decoded = jpeg.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      tolerantDecoding: false,
      maxResolutionInMP: MAX_SHEET_IMAGE_PIXELS / 1_000_000,
      maxMemoryUsageInMB: 256,
    })
    if (
      decoded.width !== expected.width ||
      decoded.height !== expected.height ||
      decoded.data.byteLength !== expected.width * expected.height * 4
    ) {
      throw new Error('decoded pixel count mismatch')
    }
  } catch {
    throw new Error('malformed JPEG image')
  }
}

function isJpegSof(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  )
}

function assertSafeDimensions(width: number, height: number): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_SHEET_IMAGE_DIMENSION ||
    height > MAX_SHEET_IMAGE_DIMENSION ||
    width * height > MAX_SHEET_IMAGE_PIXELS
  ) {
    throw new Error('sheet image dimensions exceed the dimension or pixel limit')
  }
}

function requestedDimension(value: unknown): number {
  if (value === undefined) return 0
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('sheet image dimension must be a non-negative integer')
  }
  return value
}

function outputDimensions(
  intrinsicWidth: number,
  intrinsicHeight: number,
  requestedWidth: number,
  requestedHeight: number,
): { width: number; height: number } {
  const width = requestedWidth === 0 ? undefined : requestedWidth
  const height = requestedHeight === 0 ? undefined : requestedHeight
  const result =
    width !== undefined && height !== undefined
      ? { width, height }
      : width !== undefined
        ? {
            width,
            height: Math.max(1, Math.floor((width * intrinsicHeight) / intrinsicWidth + 0.5)),
          }
        : height !== undefined
          ? {
              width: Math.max(1, Math.floor((height * intrinsicWidth) / intrinsicHeight + 0.5)),
              height,
            }
          : { width: intrinsicWidth, height: intrinsicHeight }
  assertSafeDimensions(result.width, result.height)
  return result
}

function hasTraversalSegment(value: string): boolean {
  let decoded: string
  try {
    decoded = decodeURIComponent(value)
  } catch {
    return true
  }
  return decoded.split(/[\\/]/).some((segment) => segment === '..')
}

function sameResource(left: SheetImageResource, right: SheetImageResource): boolean {
  return (
    left.mimeType === right.mimeType &&
    left.intrinsicWidth === right.intrinsicWidth &&
    left.intrinsicHeight === right.intrinsicHeight &&
    left.bytes.byteLength === right.bytes.byteLength &&
    left.bytes.every((value, index) => value === right.bytes[index])
  )
}
