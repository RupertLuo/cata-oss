import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import {
  applyPageNumType,
  applyParagraphBottomBorder,
  parseDocx,
  readSections,
  saveDocx,
  sectionSettingsFromXml,
  type SaveBlock,
} from '../src/index'
import { buildDocx } from './helpers/build-docx'

const P = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
const BREAK =
  '<w:p><w:pPr><w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
  '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>' +
  '</w:sectPr></w:pPr></w:p>'

function visibleBlocks(parsed: Awaited<ReturnType<typeof parseDocx>>): SaveBlock[] {
  return parsed.blocks
    .filter((block) => !block.hidden && block.docxIndex !== null)
    .map((block) => ({ kind: 'original', docxIndex: block.docxIndex! }))
}

describe('document decoration OOXML primitives', () => {
  it('surgically replaces only the bottom paragraph border with exact values', () => {
    const raw =
      '<w:pPr w:rsidP="00ABCDEF"><w:pStyle w:val="Normal"/><w:pBdr>' +
      '<w:top w:val="double" w:sz="12" w:space="2" w:color="112233"/>' +
      '<w:bottom w:val="single" w:sz="4" w:space="1" w:color="auto"/>' +
      '</w:pBdr><w:spacing w:after="120"/><w:jc w:val="right"/></w:pPr>'

    const changed = applyParagraphBottomBorder(raw, {
      style: 'dotDash',
      color: 'A1B2C3',
      sizeEighths: 16,
    })

    expect(changed).toContain('<w:bottom w:val="dotDash" w:sz="16" w:space="1" w:color="A1B2C3"/>')
    expect(changed).toContain('<w:top w:val="double" w:sz="12" w:space="2" w:color="112233"/>')
    expect(changed).toContain('<w:spacing w:after="120"/>')
    expect(changed).toContain('<w:jc w:val="right"/>')
    expect(changed.startsWith('<w:pPr w:rsidP="00ABCDEF">')).toBe(true)
  })

  it('normalizes a self-closing paragraph property element before adding a border', () => {
    expect(
      applyParagraphBottomBorder('<w:pPr w:rsidP="00ABCDEF"/>', {
        style: 'single',
        color: 'auto',
        sizeEighths: 8,
      }),
    ).toBe(
      '<w:pPr w:rsidP="00ABCDEF"><w:pBdr><w:bottom w:val="single" w:sz="8" w:space="1" w:color="auto"/></w:pBdr></w:pPr>',
    )
  })

  it('creates an independent selected header variant for one section', async () => {
    const oldHeader =
      '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:p><w:r><w:t>shared</w:t></w:r></w:p></w:hdr>'
    const bytes = await buildDocx({
      bodyXml:
        P('one') +
        BREAK.replace('<w:pgSz', '<w:headerReference w:type="first" r:id="rId40"/><w:pgSz') +
        P('two'),
      sectPrExtra: '<w:headerReference w:type="first" r:id="rId40"/>',
      extraRels:
        '<Relationship Id="rId40" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>',
      extraParts: [
        {
          path: 'word/header1.xml',
          xml: oldHeader,
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml',
        },
      ],
    })
    const parsed = await parseDocx(bytes)
    const sections = readSections(parsed)

    const saved = await saveDocx(parsed, visibleBlocks(parsed), {
      sectionHf: [
        {
          lastBlockIndex: sections[1].lastBlockIndex,
          kind: 'header',
          type: 'first',
          independent: true,
          ensureTitlePage: true,
          hf: { text: 'second only' },
        },
      ],
    })
    const reopened = await parseDocx(saved)
    const after = readSections(reopened)
    expect(after[0].headerRefs.first).toBe('rId40')
    expect(after[1].headerRefs.first).toBeDefined()
    expect(after[1].headerRefs.first).not.toBe('rId40')
    expect(after[1].titlePg).toBe(true)
    expect(reopened.hfParts?.[after[0].headerRefs.first!]?.text).toBe('shared')
    expect(reopened.hfParts?.[after[1].headerRefs.first!]?.text).toBe('second only')

    const archive = await JSZip.loadAsync(saved)
    const contentTypes = await archive.file('[Content_Types].xml')!.async('string')
    const rels = await archive.file('word/_rels/document.xml.rels')!.async('string')
    expect(contentTypes.match(/word\/header\d+\.xml/g)?.length).toBeGreaterThanOrEqual(2)
    expect(rels.match(/relationships\/header/g)).toHaveLength(2)
  })

  it('orders all section header references before footer references', async () => {
    const parsed = await parseDocx(await buildDocx({ bodyXml: P('one') }))
    const section = readSections(parsed)[0]
    const saved = await saveDocx(parsed, visibleBlocks(parsed), {
      sectionHf: [
        {
          lastBlockIndex: section.lastBlockIndex,
          kind: 'header',
          type: 'default',
          independent: true,
          hf: { text: 'header' },
        },
        {
          lastBlockIndex: section.lastBlockIndex,
          kind: 'footer',
          type: 'default',
          independent: true,
          hf: { text: 'footer' },
        },
      ],
    })
    const documentXml = await (
      await JSZip.loadAsync(saved)
    )
      .file('word/document.xml')!
      .async('string')
    const sectPr = documentXml.match(/<w:sectPr[\s\S]*?<\/w:sectPr>/)![0]

    expect(sectPr.indexOf('<w:headerReference')).toBeGreaterThan(0)
    expect(sectPr.indexOf('<w:footerReference')).toBeGreaterThan(
      sectPr.indexOf('<w:headerReference'),
    )
    expect(sectPr.indexOf('<w:pgSz')).toBeGreaterThan(sectPr.indexOf('<w:footerReference'))
  })

  it('never promotes tracked historical references into the live section', async () => {
    const historical =
      '<w:sectPrChange w:id="7" w:author="A"><w:sectPr>' +
      '<w:footerReference w:type="default" r:id="rId41"/>' +
      '<w:pgSz w:w="100" w:h="200"/></w:sectPr></w:sectPrChange>'
    const historicalFooter =
      '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:p><w:r><w:t>historical</w:t></w:r></w:p></w:ftr>'
    const parsed = await parseDocx(
      await buildDocx({
        bodyXml: P('one'),
        sectPrExtra: historical,
        extraRels:
          '<Relationship Id="rId41" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>',
        extraParts: [
          {
            path: 'word/footer1.xml',
            xml: historicalFooter,
            contentType:
              'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml',
          },
        ],
      }),
    )
    const section = readSections(parsed)[0]
    const saved = await saveDocx(parsed, visibleBlocks(parsed), {
      sectionHf: [
        {
          lastBlockIndex: section.lastBlockIndex,
          kind: 'footer',
          type: 'default',
          independent: false,
          hf: { text: 'live' },
        },
      ],
    })
    const documentXml = await (
      await JSZip.loadAsync(saved)
    )
      .file('word/document.xml')!
      .async('string')
    const outer = documentXml.match(/<w:sectPr[\s\S]*<\/w:sectPr>/)![0]

    expect(documentXml).toContain(historical)
    expect(outer.replace(historical, '')).not.toContain('rId41')
    const archive = await JSZip.loadAsync(saved)
    expect(await archive.file('word/footer1.xml')!.async('string')).toContain('historical')
    expect(readSections(await parseDocx(saved))[0].footerRefs.default).toBeDefined()
  })

  it('patches a live sectPr nested inside a non-final section paragraph', async () => {
    const parsed = await parseDocx(await buildDocx({ bodyXml: P('one') + BREAK + P('two') }))
    const first = readSections(parsed)[0]

    const saved = await saveDocx(parsed, visibleBlocks(parsed), {
      sectionHf: [
        {
          lastBlockIndex: first.lastBlockIndex,
          kind: 'header',
          type: 'default',
          independent: true,
          hf: { text: 'first section' },
        },
      ],
    })

    const reopened = await parseDocx(saved)
    const sections = readSections(reopened)
    expect(reopened.hfParts?.[sections[0].headerRefs.default!]?.text).toBe('first section')
    expect(sections[1].headerRefs.default).toBeUndefined()
  })

  it.each(['header', 'footer'] as const)(
    'repairs a wrong orphan %s content-type override when creating the part',
    async (kind) => {
      const archive = await JSZip.loadAsync(await buildDocx({ bodyXml: P('one') }))
      const contentTypes = await archive.file('[Content_Types].xml')!.async('string')
      archive.file(
        '[Content_Types].xml',
        contentTypes.replace(
          '</Types>',
          `<Override PartName="/word/${kind}1.xml" ContentType="application/wrong+xml"/></Types>`,
        ),
      )
      const parsed = await parseDocx(await archive.generateAsync({ type: 'uint8array' }))
      const section = readSections(parsed)[0]

      const saved = await saveDocx(parsed, visibleBlocks(parsed), {
        sectionHf: [
          {
            lastBlockIndex: section.lastBlockIndex,
            kind,
            type: 'default',
            independent: true,
            hf: { text: kind },
          },
        ],
      })
      const savedArchive = await JSZip.loadAsync(saved)
      const savedTypes = await savedArchive.file('[Content_Types].xml')!.async('string')
      const expected =
        `PartName="/word/${kind}1.xml" ` +
        `ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml"`

      expect(savedTypes).toContain(expected)
      expect(savedTypes).not.toContain('application/wrong+xml')
      expect(savedTypes.match(new RegExp(`PartName="/word/${kind}1\\.xml"`, 'g'))).toHaveLength(1)
    },
  )

  it('patches page numbering independently on every section', async () => {
    const parsed = await parseDocx(await buildDocx({ bodyXml: P('one') + BREAK + P('two') }))
    const sections = readSections(parsed)
    const saved = await saveDocx(parsed, visibleBlocks(parsed), {
      sectionPageNumber: sections.map((section, index) => ({
        lastBlockIndex: section.lastBlockIndex,
        fmt: 'lowerRoman',
        ...(index === 0 ? { start: 7 } : {}),
      })),
    })
    const after = readSections(await parseDocx(saved))
    expect(after.map(({ pageNumberFmt }) => pageNumberFmt)).toEqual(['lowerRoman', 'lowerRoman'])
    expect(after.map(({ pageNumberStart }) => pageNumberStart)).toEqual([7, undefined])
    expect(applyPageNumType(after[0].sectPrXml, 'lowerRoman', 7)).toBe(after[0].sectPrXml)
  })

  it('ignores every page-setting property nested in tracked section history', () => {
    const historical =
      '<w:sectPrChange w:id="7"><w:sectPr>' +
      '<w:pgSz w:w="100" w:h="200"/><w:pgMar w:top="11" w:right="12" w:bottom="13" w:left="14"/>' +
      '<w:pgBorders><w:top w:val="single"/></w:pgBorders><w:cols w:num="7" w:space="33"/>' +
      '<w:docGrid w:type="lines" w:linePitch="55"/><w:vAlign w:val="bottom"/>' +
      '<w:textDirection w:val="tbRl"/></w:sectPr></w:sectPrChange>'

    expect(sectionSettingsFromXml(`<w:sectPr>${historical}</w:sectPr>`)).toEqual(
      sectionSettingsFromXml('<w:sectPr/>'),
    )
  })

  it('inserts page numbering before the schema-final tracked section history', () => {
    const historical =
      '<w:sectPrChange w:id="7"><w:sectPr><w:pgSz w:w="100" w:h="200"/>' +
      '</w:sectPr></w:sectPrChange>'
    const source =
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440"/>' +
      `${historical}</w:sectPr>`

    const changed = applyPageNumType(source, 'decimal', undefined)

    expect(changed).toContain(historical)
    expect(changed.indexOf('<w:pgNumType')).toBeLessThan(changed.indexOf('<w:sectPrChange'))
  })

  it('inserts page numbering before every later CT_SectPr child rank', () => {
    const source =
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440"/>' +
      '<w:vAlign w:val="bottom"/><w:titlePg/><w:textDirection w:val="tbRl"/>' +
      '<w:bidi/><w:rtlGutter/><w:printerSettings r:id="rId9"/></w:sectPr>'

    const changed = applyPageNumType(source, 'decimal', undefined)

    for (const child of [
      '<w:vAlign',
      '<w:titlePg',
      '<w:textDirection',
      '<w:bidi',
      '<w:rtlGutter',
      '<w:printerSettings',
    ]) {
      expect(changed.indexOf('<w:pgNumType')).toBeLessThan(changed.indexOf(child))
    }
  })

  it.each(['footnote', 'endnote'] as const)(
    'repairs missing %s relationship and content-type artifacts independently',
    async (kind) => {
      const plural = `${kind}s` as 'footnotes' | 'endnotes'
      const partPath = `word/${plural}.xml`
      const relationType = `http://schemas.openxmlformats.org/officeDocument/2006/relationships/${plural}`
      const contentType = `application/vnd.openxmlformats-officedocument.wordprocessingml.${plural}+xml`
      const root = `w:${plural}`
      const entry = `w:${kind}`
      const notesXml =
        `<${root} xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
        `<${entry} w:id="1"><w:p><w:r><w:t>old</w:t></w:r></w:p></${entry}></${root}>`
      const basePart = {
        path: partPath,
        xml: notesXml,
        contentType,
      }

      const missingRelationship = await buildDocx({
        bodyXml: P('one'),
        extraParts: [basePart],
      })
      const parsedWithoutRel = await parseDocx(missingRelationship)
      const repairedRel = await saveDocx(parsedWithoutRel, visibleBlocks(parsedWithoutRel), {
        [plural]: [{ id: '1', text: 'updated' }],
      })
      const relArchive = await JSZip.loadAsync(repairedRel)
      expect(await relArchive.file('word/_rels/document.xml.rels')!.async('string')).toContain(
        relationType,
      )

      const complete = await buildDocx({
        bodyXml: P('one'),
        extraRels: `<Relationship Id="rId40" Type="${relationType}" Target="${plural}.xml"/>`,
        extraParts: [basePart],
      })
      const strippedArchive = await JSZip.loadAsync(complete)
      const contentTypes = await strippedArchive.file('[Content_Types].xml')!.async('string')
      strippedArchive.file(
        '[Content_Types].xml',
        contentTypes.replace(new RegExp(`<Override PartName="/${partPath}"[^>]*/>`), ''),
      )
      const missingOverride = await strippedArchive.generateAsync({ type: 'uint8array' })
      const parsedWithoutOverride = await parseDocx(missingOverride)
      const repairedOverride = await saveDocx(
        parsedWithoutOverride,
        visibleBlocks(parsedWithoutOverride),
        { [plural]: [{ id: '1', text: 'updated' }] },
      )
      const overrideArchive = await JSZip.loadAsync(repairedOverride)
      expect(await overrideArchive.file('[Content_Types].xml')!.async('string')).toContain(
        `PartName="/${partPath}" ContentType="${contentType}"`,
      )

      const wrongMetadata = await buildDocx({
        bodyXml: P('one'),
        extraRels:
          `<Relationship Id="rId40" Type="${relationType}" Target="wrong.xml" ` +
          'TargetMode="External"/>',
        extraParts: [basePart],
      })
      const wrongArchive = await JSZip.loadAsync(wrongMetadata)
      const wrongTypes = await wrongArchive.file('[Content_Types].xml')!.async('string')
      wrongArchive.file(
        '[Content_Types].xml',
        wrongTypes.replace(
          new RegExp(`(<Override PartName="/${partPath}" ContentType=")[^"]+`),
          '$1application/wrong+xml',
        ),
      )
      const malformed = await wrongArchive.generateAsync({ type: 'uint8array' })
      const parsedMalformed = await parseDocx(malformed)
      const repaired = await saveDocx(parsedMalformed, visibleBlocks(parsedMalformed), {
        [plural]: [{ id: '1', text: 'updated' }],
      })
      const repairedArchive = await JSZip.loadAsync(repaired)
      const repairedRels = await repairedArchive
        .file('word/_rels/document.xml.rels')!
        .async('string')
      const noteRelationship = repairedRels.match(
        new RegExp(`<Relationship\\b(?=[^>]*Type="${relationType}")[^>]*/>`),
      )![0]
      expect(noteRelationship).toContain(`Target="${plural}.xml"`)
      expect(noteRelationship).not.toContain('TargetMode=')
      const repairedTypes = await repairedArchive.file('[Content_Types].xml')!.async('string')
      expect(repairedTypes).toContain(`PartName="/${partPath}" ContentType="${contentType}"`)
      expect(repairedTypes).not.toContain('application/wrong+xml')
    },
  )
})
