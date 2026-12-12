import type { ParsedDocFull, ThemeColors, ThemeFonts } from '@genoffice/docx-engine'
import { describe, expect, it } from 'vitest'
import { docStyleCss, docThemeCss } from '../src/renderer/doc-style-css'

Object.defineProperty(globalThis, 'CSS', {
  value: { escape: (value: string) => value },
  configurable: true,
})

function parsedWithStyleFont(font: string): ParsedDocFull {
  return {
    blocks: [],
    styles: new Map([
      [
        '166',
        {
          styleId: '166',
          type: 'paragraph',
          display: { font },
        },
      ],
    ]),
    headingStyleIds: new Map(),
  } as unknown as ParsedDocFull
}

describe('docStyleCss line metrics', () => {
  it('publishes the style font natural-line factor for CJK paragraph content', () => {
    const css = docStyleCss(parsedWithStyleFont('Kaiti SC'))
    expect(css).toContain(':is(.doc-page,.page-gap-paper-overlay) [data-style="166"] {')
    expect(css).toContain('--doc-cjk-style-factor:1.7142857142857142;')
    expect(css).toContain("--doc-ascii-style-font-family:'Kaiti SC'")
    expect(css).toContain("--doc-eastasia-style-font-family:'Kaiti SC'")
  })

  it('applies live theme rules to pages and detached page-gap overlays', () => {
    const css = docThemeCss(
      { minor: 'Aptos', major: 'Cambria' } as ThemeFonts,
      { accent1: '123456' } as ThemeColors,
    )

    expect(css).toContain(':is(.doc-page,.page-gap-paper-overlay)')
    expect(css).toContain(':is(.doc-page,.page-gap-paper-overlay) h1')
  })

  it('never paints paragraph underline or strike on the ancestor while character styles stay run-local', () => {
    const parsed = {
      blocks: [],
      styles: new Map([
        [
          'ParagraphDecor',
          {
            styleId: 'ParagraphDecor',
            type: 'paragraph',
            display: { underline: true, strike: true },
          },
        ],
        [
          'CharacterDecor',
          {
            styleId: 'CharacterDecor',
            type: 'character',
            display: { underline: true },
          },
        ],
      ]),
      headingStyleIds: new Map(),
    } as unknown as ParsedDocFull
    const css = docStyleCss(parsed)

    expect(css).not.toMatch(/\[data-style="ParagraphDecor"\][^{]*\{[^}]*text-decoration/)
    expect(css).toMatch(/\[data-style="CharacterDecor"\][^{]*\{[^}]*text-decoration:underline/)
  })
})
