export interface UtifImageFileDirectory {
  [tag: string]: unknown
  data: Uint8Array
  width: number
  height: number
}

export interface UtifApi {
  decode(buffer: Uint8Array | ArrayBuffer): UtifImageFileDirectory[]
  decodeImage(buffer: Uint8Array | ArrayBuffer, ifd: UtifImageFileDirectory): void
  toRGBA8(ifd: UtifImageFileDirectory): Uint8Array
  encodeImage(rgba: Uint8Array, width: number, height: number): ArrayBuffer
}

declare const UTIF: UtifApi

export default UTIF
