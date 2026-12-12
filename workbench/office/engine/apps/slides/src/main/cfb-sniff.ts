/**
 * CFB (OLE2 compound document) sniffing: legacy .ppt and encrypted OOXML (password-protected pptx) share the same magic number.
 * The latter has both EncryptionInfo and EncryptedPackage streams in its directory
 * (stream names in UTF-16LE), which distinguishes it from legacy and malformed CFB files.
 */
const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const ENCRYPTION_INFO_STREAM_UTF16 = Buffer.from('EncryptionInfo', 'utf16le')
const ENCRYPTED_STREAM_UTF16 = Buffer.from('EncryptedPackage', 'utf16le')

export function isCfbHeader(head: Buffer): boolean {
  return head.length >= 8 && head.subarray(0, 8).equals(CFB_MAGIC)
}

export function cfbKind(bytes: Buffer): 'legacy' | 'encrypted' | null {
  if (!isCfbHeader(bytes)) return null
  return bytes.includes(ENCRYPTION_INFO_STREAM_UTF16) && bytes.includes(ENCRYPTED_STREAM_UTF16)
    ? 'encrypted'
    : 'legacy'
}
