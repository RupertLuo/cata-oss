import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, test } from 'node:test'
import JSZip from 'jszip'

import { inspectWordDocument } from '../word-private-regression.mjs'

const cliPath = resolve(import.meta.dirname, '../word-private-regression.mjs')

async function syntheticDocx() {
  const zip = new JSZip()
  zip.file(
    'word/document.xml',
    String.raw`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>fixture-one</w:t></w:r>
      <w:r><w:fldChar w:fldCharType="begin"/></w:r>
      <w:r><w:instrText xml:space="preserve"> CITATION fixture l 1 </w:instrText></w:r>
      <w:r><w:fldChar w:fldCharType="separate"/></w:r>
      <w:r><w:t>[1]</w:t></w:r>
      <w:r><w:fldChar w:fldCharType="end"/></w:r>
    </w:p>
    <w:tbl/>
    <w:p><w:r><w:t>fixture-two</w:t></w:r></w:p>
  </w:body>
</w:document>`,
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}

describe('word private regression inspector', () => {
  test('reports only content-free inventory for a synthetic DOCX', async () => {
    const bytes = await syntheticDocx()
    const directory = await mkdtemp(join(tmpdir(), 'word-private-regression-'))
    const filePath = join(directory, 'synthetic.docx')
    await writeFile(filePath, bytes)

    assert.deepEqual(await inspectWordDocument(filePath), {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      citationFieldCount: 1,
      fieldCount: 1,
      tableCount: 1,
      paragraphCount: 2,
    })
  })

  test('fails clearly when OFFICE_COMPAT_DOCX is missing', () => {
    const { OFFICE_COMPAT_DOCX: _removed, ...env } = process.env
    const result = spawnSync(process.execPath, [cliPath], { encoding: 'utf8', env })

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /OFFICE_COMPAT_DOCX is required/)
    assert.equal(result.stdout, '')
  })

  test('fails clearly when OFFICE_COMPAT_DOCX does not exist', () => {
    const missingPath = join(tmpdir(), `missing-private-${process.pid}.docx`)
    const result = spawnSync(process.execPath, [cliPath], {
      encoding: 'utf8',
      env: { ...process.env, OFFICE_COMPAT_DOCX: missingPath },
    })

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /OFFICE_COMPAT_DOCX does not exist/)
    assert.equal(result.stdout, '')
  })

  test('does not expose the private input path when inspection fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'word-private-regression-'))
    const filePath = join(directory, 'sensitive-corpus-name.docx')
    await writeFile(filePath, 'not a zip')

    const result = spawnSync(process.execPath, [cliPath], {
      encoding: 'utf8',
      env: { ...process.env, OFFICE_COMPAT_DOCX: filePath },
    })

    assert.notEqual(result.status, 0)
    assert.doesNotMatch(result.stderr, /sensitive-corpus-name|word-private-regression-/)
    assert.match(result.stderr, /inspection failed/)
    assert.equal(result.stdout, '')
  })
})
