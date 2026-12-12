import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { parseDocx, saveDocx } from '@genoffice/docx-engine'
import { openPptx, savePptx } from '@genoffice/pptx-engine'
import JSZip from 'jszip'

import {
  generateOfficeTemplates,
  TEMPLATE_EXPECTATIONS,
  CATA_TEMPLATE_OBSERVATIONS,
} from '../generate-office-templates.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = resolve(here, '..', '..')
const temporaryDirectories = []

async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), 'cata-office-templates-'))
  temporaryDirectories.push(directory)
  return directory
}

function digest(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

async function parts(bytes) {
  const zip = await JSZip.loadAsync(bytes)
  return Object.values(zip.files)
    .filter((entry) => !entry.dir)
    .map((entry) => entry.name)
    .sort()
}

test.after(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

test('generates byte-identical owned templates with normalized inventories and hashes', async () => {
  const first = await temporary()
  const second = await temporary()
  const firstManifest = await generateOfficeTemplates({ outputDirectory: first })
  const secondManifest = await generateOfficeTemplates({ outputDirectory: second })

  assert.deepEqual(firstManifest, secondManifest)
  assert.equal(firstManifest.manifest_version, 1)
  assert.equal(firstManifest.provenance.copied_cata_bytes, false)
  assert.match(firstManifest.provenance.notice, /project-owned/i)
  assert.deepEqual(firstManifest.compatibility_observations, CATA_TEMPLATE_OBSERVATIONS)
  assert.equal(firstManifest.compatibility_observations.document.entry_count, 8)
  assert.equal(firstManifest.compatibility_observations.spreadsheet.entry_count, 9)
  assert.equal(firstManifest.compatibility_observations.presentation.entry_count, 37)
  assert.equal(firstManifest.compatibility_observations.presentation.defaults.layout_count, 11)
  assert.equal(
    firstManifest.compatibility_observations.presentation.defaults.initial_slide_layout,
    'slideLayout1',
  )
  for (const [format, expectation] of Object.entries(TEMPLATE_EXPECTATIONS)) {
    const record = firstManifest.templates[format]
    const firstBytes = await readFile(join(first, record.file))
    const secondBytes = await readFile(join(second, record.file))
    assert.deepEqual(firstBytes, secondBytes, `${format} bytes`)
    assert.equal(record.byte_length, firstBytes.byteLength)
    assert.equal(record.digest, digest(firstBytes))
    assert.deepEqual(record.parts, expectation.parts)
    assert.deepEqual(await parts(firstBytes), expectation.parts)
  }
  assert.deepEqual(JSON.parse(await readFile(join(first, 'manifest.json'), 'utf8')), firstManifest)
})

test('checked-in templates exactly match a fresh generation', async () => {
  const generated = await temporary()
  await generateOfficeTemplates({ outputDirectory: generated })
  const checkedIn = join(repositoryRoot, 'assets', 'templates')
  for (const file of ['blank.docx', 'blank.xlsx', 'blank.pptx', 'manifest.json']) {
    assert.deepEqual(
      await readFile(join(checkedIn, file)),
      await readFile(join(generated, file)),
      file,
    )
  }
})

test('declares and emits the observed-compatible blank visual defaults', async () => {
  const output = await temporary()
  const manifest = await generateOfficeTemplates({ outputDirectory: output })

  assert.deepEqual(manifest.templates.document.defaults.page_twips, {
    width: 11906,
    height: 16838,
    margin: 1440,
  })
  const docx = await JSZip.loadAsync(await readFile(join(output, 'blank.docx')))
  const documentXml = await docx.file('word/document.xml').async('string')
  const stylesXml = await docx.file('word/styles.xml').async('string')
  const docxRootRelationships = await docx.file('_rels/.rels').async('string')
  const docxRelationships = await docx.file('word/_rels/document.xml.rels').async('string')
  assert.match(documentXml, /<w:pgSz w:w="11906" w:h="16838"\/>/)
  assert.match(stylesXml, /w:ascii="Times New Roman"/)
  assert.match(stylesXml, /w:eastAsia="Microsoft YaHei"/)
  assert.match(stylesXml, /<w:color w:val="1F4E79"\/>/)
  assert.match(docxRootRelationships, /Target="word\/document.xml"/)
  assert.match(docxRelationships, /Target="styles.xml"/)
  assert.match(docxRelationships, /Target="numbering.xml"/)

  assert.deepEqual(manifest.templates.spreadsheet.defaults, {
    sheet_name: 'Sheet1',
    active_cell: 'A1',
    empty_dimension: 'A1',
    default_row_height: 20,
    default_font: 'Aptos',
    default_font_points: 11,
  })
  const xlsx = await JSZip.loadAsync(await readFile(join(output, 'blank.xlsx')))
  assert.match(await xlsx.file('_rels/.rels').async('string'), /Target="xl\/workbook.xml"/)
  assert.match(await xlsx.file('xl/workbook.xml').async('string'), /<sheet name="Sheet1"/)
  assert.match(
    await xlsx.file('xl/_rels/workbook.xml.rels').async('string'),
    /Target="worksheets\/sheet1.xml"/,
  )
  assert.match(
    await xlsx.file('xl/worksheets/sheet1.xml').async('string'),
    /<dimension ref="A1"\/><sheetFormatPr baseColWidth="10" defaultRowHeight="20"\/><sheetData><\/sheetData>/,
  )
  const spreadsheetStyles = await xlsx.file('xl/styles.xml').async('string')
  assert.match(spreadsheetStyles, /<color rgb="FF000000"\/>/)
  assert.match(spreadsheetStyles, /<name val="Aptos"\/>/)

  assert.deepEqual(manifest.templates.presentation.defaults.slide_emu, {
    width: 12192000,
    height: 6858000,
  })
  const pptx = await JSZip.loadAsync(await readFile(join(output, 'blank.pptx')))
  assert.match(await pptx.file('_rels/.rels').async('string'), /Target="ppt\/presentation.xml"/)
  assert.match(
    await pptx.file('ppt/presentation.xml').async('string'),
    /<p:sldSz cx="12192000" cy="6858000"\/>/,
  )
  const presentationRelationships = await pptx
    .file('ppt/_rels/presentation.xml.rels')
    .async('string')
  assert.match(presentationRelationships, /Target="slideMasters\/slideMaster1.xml"/)
  assert.match(presentationRelationships, /Target="slides\/slide1.xml"/)
  assert.match(
    await pptx.file('ppt/slides/_rels/slide1.xml.rels').async('string'),
    /Target="\.\.\/slideLayouts\/slideLayout1.xml"/,
  )
  assert.match(await pptx.file('ppt/slideLayouts/slideLayout1.xml').async('string'), /type="blank"/)
  const theme = await pptx.file('ppt/theme/theme1.xml').async('string')
  assert.match(theme, /<a:latin typeface="Aptos Display"\/>/)
  assert.match(theme, /<a:latin typeface="Aptos"\/>/)
  assert.match(theme, /<a:ea typeface="Microsoft YaHei"\/>/)
  assert.match(theme, /<a:accent1><a:srgbClr val="1F4E79"\/><\/a:accent1>/)
})

test('generated DOCX and PPTX survive project engine open-save-reopen', async () => {
  const output = await temporary()
  await generateOfficeTemplates({ outputDirectory: output })

  const document = await parseDocx(await readFile(join(output, 'blank.docx')))
  const documentAgain = await parseDocx(
    await saveDocx(
      document,
      document.blocks.map((_, docxIndex) => ({ kind: 'original', docxIndex })),
    ),
  )
  assert.equal(documentAgain.blocks.filter((block) => !block.hidden).length, 1)

  const presentation = await openPptx(await readFile(join(output, 'blank.pptx')))
  const presentationAgain = await openPptx(await savePptx(presentation))
  assert.equal(presentationAgain.deck.slides.length, 1)
  assert.deepEqual(presentationAgain.deck.size, { cx: 12192000, cy: 6858000 })
})
