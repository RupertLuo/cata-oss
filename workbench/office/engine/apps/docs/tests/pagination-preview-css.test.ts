import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(import.meta.dirname, '../src/renderer/styles.css'), 'utf8')

describe('pagination preview flow geometry', () => {
  it('keeps page-gap nodes as zero-height margin-collapse barriers in preview clones', () => {
    expect(css).toMatch(
      /\.pv-clip \.doc-page > \.page-gap:not\(\.page-gap-cut\)\s*{[^}]*display:\s*flow-root;[^}]*height:\s*0\s*!important;[^}]*overflow:\s*hidden;/s,
    )
  })
})
