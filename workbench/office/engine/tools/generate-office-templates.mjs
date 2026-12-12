import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import JSZip from 'jszip'

import { blankXlsxBuffer } from '../apps/sheets/src/gateway/csv-import.ts'
import { buildBlankDocx } from '../packages/docx-engine/src/blank.ts'
import { createBlankPptx } from '../packages/pptx-engine/src/blank.ts'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fixedZipDate = () => new Date(1980, 0, 1, 0, 0, 0, 0)
const xmlDeclaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

export const CATA_TEMPLATE_OBSERVATIONS = Object.freeze({
  evidence: 'Cata 0.0.0.260 normalized resource inventory and default-property observations',
  copied_bytes: false,
  document: Object.freeze({
    entry_count: 8,
    parts: Object.freeze([
      '[Content_Types].xml',
      '_rels/.rels',
      'docProps/app.xml',
      'docProps/core.xml',
      'docProps/meta.xml',
      'word/_rels/document.xml.rels',
      'word/document.xml',
      'word/theme/theme1.xml',
    ]),
    defaults: Object.freeze({
      empty_paragraph_count: 1,
      section_properties: 'empty',
      theme_latin_font: 'Times New Roman',
    }),
  }),
  spreadsheet: Object.freeze({
    entry_count: 9,
    parts: Object.freeze([
      '[Content_Types].xml',
      '_rels/.rels',
      'docProps/app.xml',
      'docProps/core.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/theme/theme1.xml',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
    ]),
    defaults: Object.freeze({
      sheet_name: 'Sheet1',
      empty_dimension: 'A1',
      default_row_height: 16,
      default_font: 'Aptos Narrow',
      default_font_points: 12,
    }),
  }),
  presentation: Object.freeze({
    entry_count: 37,
    parts: Object.freeze([
      '[Content_Types].xml',
      '_rels/.rels',
      'docProps/app.xml',
      'docProps/core.xml',
      'docProps/thumbnail.jpeg',
      'ppt/_rels/presentation.xml.rels',
      'ppt/presProps.xml',
      'ppt/presentation.xml',
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      'ppt/slideLayouts/_rels/slideLayout10.xml.rels',
      'ppt/slideLayouts/_rels/slideLayout11.xml.rels',
      'ppt/slideLayouts/_rels/slideLayout2.xml.rels',
      'ppt/slideLayouts/_rels/slideLayout3.xml.rels',
      'ppt/slideLayouts/_rels/slideLayout4.xml.rels',
      'ppt/slideLayouts/_rels/slideLayout5.xml.rels',
      'ppt/slideLayouts/_rels/slideLayout6.xml.rels',
      'ppt/slideLayouts/_rels/slideLayout7.xml.rels',
      'ppt/slideLayouts/_rels/slideLayout8.xml.rels',
      'ppt/slideLayouts/_rels/slideLayout9.xml.rels',
      'ppt/slideLayouts/slideLayout1.xml',
      'ppt/slideLayouts/slideLayout10.xml',
      'ppt/slideLayouts/slideLayout11.xml',
      'ppt/slideLayouts/slideLayout2.xml',
      'ppt/slideLayouts/slideLayout3.xml',
      'ppt/slideLayouts/slideLayout4.xml',
      'ppt/slideLayouts/slideLayout5.xml',
      'ppt/slideLayouts/slideLayout6.xml',
      'ppt/slideLayouts/slideLayout7.xml',
      'ppt/slideLayouts/slideLayout8.xml',
      'ppt/slideLayouts/slideLayout9.xml',
      'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      'ppt/slideMasters/slideMaster1.xml',
      'ppt/slides/_rels/slide1.xml.rels',
      'ppt/slides/slide1.xml',
      'ppt/tableStyles.xml',
      'ppt/theme/theme1.xml',
      'ppt/viewProps.xml',
    ]),
    defaults: Object.freeze({
      slide_emu: Object.freeze({ width: 12192000, height: 6858000 }),
      slide_count: 1,
      layout_count: 11,
      blank_layout: 'slideLayout7',
      initial_slide_layout: 'slideLayout1',
      initial_slide_layout_type: 'title',
      major_latin_font: 'Aptos Display',
      minor_latin_font: 'Aptos',
    }),
  }),
})

export const TEMPLATE_EXPECTATIONS = Object.freeze({
  document: Object.freeze({
    file: 'blank.docx',
    mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    parts: Object.freeze([
      '[Content_Types].xml',
      '_rels/.rels',
      'word/_rels/document.xml.rels',
      'word/document.xml',
      'word/numbering.xml',
      'word/styles.xml',
    ]),
    defaults: Object.freeze({
      page_twips: Object.freeze({ width: 11906, height: 16838, margin: 1440 }),
      latin_font: 'Times New Roman',
      east_asia_font: 'Microsoft YaHei',
      heading_color: '1F4E79',
      paragraph_count: 1,
    }),
  }),
  spreadsheet: Object.freeze({
    file: 'blank.xlsx',
    mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    parts: Object.freeze([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
    ]),
    defaults: Object.freeze({
      sheet_name: 'Sheet1',
      active_cell: 'A1',
      empty_dimension: 'A1',
      default_row_height: 20,
      default_font: 'Aptos',
      default_font_points: 11,
    }),
  }),
  presentation: Object.freeze({
    file: 'blank.pptx',
    mime_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    parts: Object.freeze([
      '[Content_Types].xml',
      '_rels/.rels',
      'ppt/_rels/presentation.xml.rels',
      'ppt/presentation.xml',
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      'ppt/slideLayouts/slideLayout1.xml',
      'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      'ppt/slideMasters/slideMaster1.xml',
      'ppt/slides/_rels/slide1.xml.rels',
      'ppt/slides/slide1.xml',
      'ppt/theme/theme1.xml',
    ]),
    defaults: Object.freeze({
      slide_emu: Object.freeze({ width: 12192000, height: 6858000 }),
      layout: 'blank',
      slide_count: 1,
      major_latin_font: 'Aptos Display',
      minor_latin_font: 'Aptos',
      east_asia_font: 'Microsoft YaHei',
      accent_color: '1F4E79',
    }),
  }),
})

function digest(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

async function replaceTextPart(zip, path, transform) {
  const entry = zip.file(path)
  if (entry === null) throw new Error(`template ZIP entry is missing: ${path}`)
  zip.file(path, transform(await entry.async('string')), { createFolders: false })
}

async function normalizeDocument(zip) {
  await replaceTextPart(zip, 'word/styles.xml', (xml) =>
    xml.replaceAll('Calibri', 'Times New Roman'),
  )
}

async function normalizeSpreadsheet(zip) {
  await replaceTextPart(zip, 'xl/worksheets/sheet1.xml', (xml) =>
    xml.replace(
      '<dimension ref="A1:A1"/><sheetData>',
      '<dimension ref="A1"/><sheetFormatPr baseColWidth="10" defaultRowHeight="20"/><sheetData>',
    ),
  )
  await replaceTextPart(zip, '[Content_Types].xml', (xml) =>
    xml.replace(
      '</Types>',
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
    ),
  )
  await replaceTextPart(zip, 'xl/_rels/workbook.xml.rels', (xml) =>
    xml.replace(
      '</Relationships>',
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    ),
  )
  zip.file(
    'xl/styles.xml',
    xmlDeclaration +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<fonts count="1"><font><sz val="11"/><color rgb="FF000000"/><name val="Aptos"/><family val="2"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>',
    { createFolders: false },
  )
}

async function normalizePresentation(zip) {
  await replaceTextPart(zip, 'ppt/theme/theme1.xml', (xml) =>
    xml
      .replace('typeface="Calibri Light"', 'typeface="Aptos Display"')
      .replace('typeface="Calibri"', 'typeface="Aptos"')
      .replace('<a:srgbClr val="C43E1C"/>', '<a:srgbClr val="1F4E79"/>'),
  )
}

async function canonicalizeZip(bytes, normalize) {
  const source = await JSZip.loadAsync(bytes)
  await normalize(source)
  const paths = Object.values(source.files)
    .filter((entry) => !entry.dir)
    .map((entry) => entry.name)
    .sort()
  const target = new JSZip()
  for (const path of paths) {
    const entry = source.file(path)
    if (entry === null) throw new Error(`template ZIP entry disappeared: ${path}`)
    target.file(path, await entry.async('uint8array'), {
      binary: true,
      createFolders: false,
      date: fixedZipDate(),
      compression: 'DEFLATE',
      compressionOptions: { level: 9 },
      dosPermissions: 0,
    })
  }
  return target.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
    platform: 'DOS',
    streamFiles: false,
  })
}

async function assertParts(format, bytes, expected) {
  const zip = await JSZip.loadAsync(bytes)
  const actual = Object.values(zip.files)
    .filter((entry) => !entry.dir)
    .map((entry) => entry.name)
    .sort()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${format} template parts do not match the normalized inventory`)
  }
}

export async function generateOfficeTemplates({ outputDirectory } = {}) {
  const output = resolve(outputDirectory ?? resolve(repositoryRoot, 'assets', 'templates'))
  await mkdir(output, { recursive: true })
  const generated = {
    document: await canonicalizeZip(
      await buildBlankDocx({ eastAsiaFont: 'Microsoft YaHei' }),
      normalizeDocument,
    ),
    spreadsheet: await canonicalizeZip(await blankXlsxBuffer(), normalizeSpreadsheet),
    presentation: await canonicalizeZip(await createBlankPptx(), normalizePresentation),
  }
  const templates = {}
  for (const format of ['document', 'spreadsheet', 'presentation']) {
    const expectation = TEMPLATE_EXPECTATIONS[format]
    const bytes = generated[format]
    await assertParts(format, bytes, expectation.parts)
    await writeFile(resolve(output, expectation.file), bytes)
    templates[format] = {
      file: expectation.file,
      mime_type: expectation.mime_type,
      byte_length: bytes.byteLength,
      digest: digest(bytes),
      parts: [...expectation.parts],
      defaults: expectation.defaults,
    }
  }
  const manifest = {
    manifest_version: 1,
    provenance: {
      notice:
        'Project-owned templates generated from Cata-office builders; Cata inventories and defaults are normalized factual observations only.',
      copied_cata_bytes: false,
    },
    compatibility_observations: CATA_TEMPLATE_OBSERVATIONS,
    templates,
  }
  await writeFile(resolve(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

function parseArguments(arguments_) {
  if (arguments_.length === 0) return {}
  if (arguments_.length !== 2 || arguments_[0] !== '--output' || arguments_[1].length === 0) {
    throw new Error('usage: generate-office-templates [--output DIR]')
  }
  return { outputDirectory: arguments_[1] }
}

const invokedPath = process.argv[1] === undefined ? undefined : resolve(process.argv[1])
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    const manifest = await generateOfficeTemplates(parseArguments(process.argv.slice(2)))
    for (const template of Object.values(manifest.templates)) {
      process.stdout.write(`${template.file} ${template.digest}\n`)
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
