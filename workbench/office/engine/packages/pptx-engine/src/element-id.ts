/** Stable, deck-global element identity derived from the slide part and OOXML cNvPr id. */
export function stableElementId(prefix: string, slidePath: string, nonVisualId: string): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(`${slidePath}\0${nonVisualId}`)) {
    hash ^= BigInt(byte)
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return `${prefix}_${hash.toString(36)}`
}
