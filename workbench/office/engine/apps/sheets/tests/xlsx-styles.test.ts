import { describe, expect, it } from 'vitest'
import { parseNamespacedXml } from '../src/gateway/ooxml-package-xml'
import { importResolvedSheetFormats } from '../src/gateway/xlsx-format-import'
import { StylesheetEditor } from '../src/gateway/xlsx-styles'

function editableStyles(font: string): string {
  return `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1">${font}</fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf fontId="0" fillId="0" borderId="0"/></cellXfs></styleSheet>`
}

describe('resolved XLSX style import', () => {
  it.each([
    ['bold', '<font><b></b></font>', { bold: false }, '<font><b val="0"/></font>'],
    ['italic', '<font><i></i></font>', { italic: false }, '<font><i val="0"/></font>'],
    [
      'underline',
      '<font><u val="double"></u></font>',
      { underline: false },
      '<font><u val="none"/></font>',
    ],
    [
      'strikethrough',
      '<font><strike></strike></font>',
      { strikethrough: false },
      '<font><strike val="0"/></font>',
    ],
    ['size', '<font><sz val="11"></sz></font>', { fontSize: 14 }, '<font><sz val="14"/></font>'],
    [
      'color',
      '<font><color rgb="FF112233"></color></font>',
      { fontColor: '#445566' },
      '<font><color rgb="FF445566"/></font>',
    ],
    [
      'name',
      '<font><name val="Old"></name></font>',
      { fontFamily: 'New' },
      '<font><name val="New"/></font>',
    ],
    [
      'opaque same-property boolean',
      '<font><b val="invalid"></b></font>',
      { bold: true },
      '<font><b/></font>',
    ],
  ] as const)(
    'replaces a paired %s font child without leaving orphan XML',
    (_case, font, delta, expectedFont) => {
      const editor = new StylesheetEditor(editableStyles(font))
      expect(editor.resolveStyle(0, delta)).toBe(1)

      const xml = editor.serialize()
      expect(xml).toContain(`<fonts count="2">${font}${expectedFont}</fonts>`)
      expect(() => parseNamespacedXml(xml, 'xl/styles.xml')).not.toThrow()
    },
  )

  it('refuses to replace a paired font child with a nonempty body', () => {
    const editor = new StylesheetEditor(editableStyles('<font><b><extLst/></b></font>'))
    expect(() => editor.resolveStyle(0, { bold: false })).toThrow(
      'cannot safely replace nonempty paired font property b',
    )
  })

  it('replaces a paired border edge without leaving orphan XML', () => {
    const source = editableStyles('<font/>').replace(
      '<borders count="1"><border/></borders>',
      '<borders count="1"><border><left style="thin"></left></border></borders>',
    )
    const editor = new StylesheetEditor(source)
    expect(editor.resolveStyle(0, { borderLeft: null })).toBe(1)

    const xml = editor.serialize()
    expect(xml).toContain(
      '<borders count="2"><border><left style="thin"></left></border><border><left/></border></borders>',
    )
    expect(() => parseNamespacedXml(xml, 'xl/styles.xml')).not.toThrow()
  })

  it('treats standard font classification metadata and an empty diagonal as non-opaque', () => {
    const stylesXml = `<styleSheet>
      <fonts><font><family val="2"/><charset val="134"/><scheme val="minor"/></font></fonts>
      <fills><fill><patternFill patternType="none"/></fill></fills>
      <borders><border diagonalUp="0" diagonalDown="false"><left/><right/><top/><bottom/><diagonal/></border></borders>
      <cellXfs><xf fontId="0" fillId="0" borderId="0"/></cellXfs>
    </styleSheet>`
    const worksheetXml = `<worksheet><sheetData><row r="1"><c r="A1" s="0"/></row></sheetData></worksheet>`

    const imported = importResolvedSheetFormats(worksheetXml, stylesXml)
    expect(imported.styles?.A1?.persistence).toEqual({ xfIndex: 0 })
    expect(imported.cellBorders).toBeUndefined()
  })

  it('imports a direct cell xf without losing explicit false or double underline', () => {
    const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="0&quot;元&quot;"/></numFmts>
  <fonts count="2"><font/><font><b val="0"/><i/><u val="double"/><color rgb="7F123456"/><name val="Noto &amp; CJK"/><sz val="11"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFABCDEF"/></patternFill></fill></fills>
  <borders count="1"><border/></borders>
  <cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="164" fontId="1" fillId="1" borderId="0" applyFont="1" applyFill="1" applyNumberFormat="1"><alignment horizontal="centerContinuous" vertical="distributed" wrapText="0"/></xf></cellXfs>
</styleSheet>`
    const worksheetXml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"/></row></sheetData></worksheet>`

    expect(importResolvedSheetFormats(worksheetXml, stylesXml)).toEqual({
      styles: {
        A1: {
          bold: false,
          italic: true,
          underline: true,
          underlineStyle: 'double',
          fontFamily: 'Noto & CJK',
          fontSize: 11,
          fontColor: '7F123456',
          fillColor: 'FFABCDEF',
          numberFormat: '0"元"',
          horizontalAlign: 'center_continuous',
          verticalAlign: 'distributed',
          wrapText: false,
          persistence: { xfIndex: 1 },
        },
      },
      cellBorders: undefined,
    })
  })

  it('resolves row/column inheritance, theme/RGB colors, borders, and opaque blockers', () => {
    const stylesXml = `<styleSheet>
      <fonts count="3"><font/><font><color theme="4"/><b/></font><font><color rgb="112233"/><vertAlign val="superscript"/></font></fonts>
      <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
      <borders count="2"><border/><border><left style="thin"><color rgb="80AABBCC"/></left><right style="double"><color theme="4"/></right><top style="hair"/><bottom style="dotted"><color rgb="445566"/></bottom></border></borders>
      <cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="1"><alignment horizontal="fill" vertical="justify" wrapText="1" textRotation="255" indent="2"/></xf><xf numFmtId="0" fontId="2" fillId="0" borderId="0"><extLst><ext uri="opaque"/></extLst></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="0"><alignment shrinkToFit="1"/></xf></cellXfs>
    </styleSheet>`
    const themeXml = `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2><a:accent1><a:srgbClr val="4F81BD"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`
    const worksheetXml = `<worksheet><cols><col min="2" max="2" style="1"/></cols><sheetData>
      <row r="1" s="1" customFormat="1"><c r="A1"><v>1</v></c><c r="B1" s="2"/></row>
      <row r="2"><c r="B2"/><c r="C2" s="1"/><c r="D2" s="3"/></row>
    </sheetData></worksheet>`

    const imported = importResolvedSheetFormats(worksheetXml, stylesXml, themeXml)
    expect(imported.styles?.A1).toMatchObject({
      bold: true,
      fontColor: 'FF4F81BD',
      horizontalAlign: 'fill',
      verticalAlign: 'justify',
      wrapText: true,
      textRotation: 'vertical',
      indent: 2,
      persistence: { xfIndex: 1, inherited: 'row' },
    })
    expect(imported.styles?.B2).toMatchObject({
      bold: true,
      persistence: { xfIndex: 1, inherited: 'column' },
    })
    expect(imported.styles?.B1).toMatchObject({
      fontColor: 'FF112233',
      persistence: { xfIndex: 2, opaque: true },
    })
    expect(imported.styles?.D2?.persistence).toMatchObject({ xfIndex: 3, opaque: true })
    expect(imported.cellBorders?.C2).toEqual({
      left: { style: 'thin', color: '80AABBCC' },
      right: { style: 'double', color: 'FF4F81BD' },
      top: { style: 'hair', color: 'FF000000' },
      bottom: { style: 'dotted', color: 'FF445566' },
    })
  })

  it('marks every unsupported color, fill, and border detail opaque', () => {
    const stylesXml = `<styleSheet>
      <fonts count="7"><font/><font><color theme="4" tint="0.25"/></font><font><color indexed="9"/></font><font><color auto="1"/></font><font><family val="6"/></font><font><charset val="256"/></font><font><scheme val="accent"/></font></fonts>
      <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="mediumGray"><fgColor rgb="FFFF0000"/><bgColor rgb="FFFFFFFF"/></patternFill></fill></fills>
      <borders count="4"><border/><border diagonalUp="1"><diagonal style="thin"><color rgb="FFFF0000"/></diagonal></border><border><left style="thin"><color auto="1"/></left></border><border><extLst><ext uri="opaque"/></extLst></border></borders>
      <cellXfs count="11"><xf/><xf fontId="1"/><xf fontId="2"/><xf fontId="3"/><xf fillId="1"/><xf borderId="1"/><xf borderId="2"/><xf borderId="3"/><xf fontId="4"/><xf fontId="5"/><xf fontId="6"/></cellXfs>
    </styleSheet>`
    const worksheetXml = `<worksheet><sheetData><row r="1">
      <c r="A1" s="1"/><c r="B1" s="2"/><c r="C1" s="3"/><c r="D1" s="4"/>
      <c r="E1" s="5"/><c r="F1" s="6"/><c r="G1" s="7"/><c r="H1" s="8"/>
      <c r="I1" s="9"/><c r="J1" s="10"/>
    </row></sheetData></worksheet>`

    const imported = importResolvedSheetFormats(worksheetXml, stylesXml)
    for (const address of ['A1', 'B1', 'C1', 'D1', 'E1', 'F1', 'G1', 'H1', 'I1', 'J1']) {
      expect(imported.styles?.[address]?.persistence?.opaque, address).toBe(true)
    }
  })

  it.each([
    ['an unknown font attribute', '<font mystery="1"><family val="2"/></font>'],
    ['a qualified font attribute', '<font xmlns:vendor="urn:vendor"><family val="2"/></font>'],
    ['an invalid boolean value', '<font><b val="invalid"/></font>'],
    ['a non-finite size', '<font><sz val="NaN"/></font>'],
    ['a zero size', '<font><sz val="0"/></font>'],
    ['an oversized size', '<font><sz val="410"/></font>'],
    ['an empty name', '<font><name val=""/></font>'],
    ['an oversized name', `<font><name val="${'A'.repeat(129)}"/></font>`],
    ['an unsupported underline value', '<font><u val="dash"/></font>'],
    ['an unknown supported-child attribute', '<font><i mystery="1"/></font>'],
    ['duplicate boolean children', '<font><strike/><strike/></font>'],
    ['duplicate value children', '<font><sz val="11"/><sz val="12"/></font>'],
    ['duplicate colors', '<font><color rgb="FF112233"/><color rgb="FF445566"/></font>'],
  ])('marks %s opaque', (_case, font) => {
    const stylesXml = `<styleSheet>
      <fonts><font/>${font}</fonts>
      <fills><fill/></fills><borders><border/></borders>
      <cellXfs><xf/><xf fontId="1"/></cellXfs>
    </styleSheet>`
    const worksheetXml = `<worksheet><sheetData><row r="1"><c r="A1" s="1"/></row></sheetData></worksheet>`

    expect(
      importResolvedSheetFormats(worksheetXml, stylesXml).styles?.A1?.persistence?.opaque,
    ).toBe(true)
  })

  it('accepts supported paired font children with strict boundary values', () => {
    const stylesXml = `<styleSheet>
      <fonts><font/><font><b val = "true"></b><i val = "false"></i><u val="none"></u><strike val="1"></strike><sz val="409"></sz><color rgb="FF123456"></color><name val="A"></name><family val="0"></family><charset val="255"></charset><scheme val="none"></scheme></font></fonts>
      <fills><fill/></fills><borders><border/></borders>
      <cellXfs><xf/><xf fontId="1"/></cellXfs>
    </styleSheet>`
    const worksheetXml = `<worksheet><sheetData><row r="1"><c r="A1" s="1"/></row></sheetData></worksheet>`

    expect(importResolvedSheetFormats(worksheetXml, stylesXml).styles?.A1).toEqual({
      bold: true,
      italic: false,
      underline: false,
      strikethrough: true,
      fontFamily: 'A',
      fontSize: 409,
      fontColor: 'FF123456',
      numberFormat: 'General',
      persistence: { xfIndex: 1 },
    })
  })

  it('resolves built-in date format 14 and marks an unknown nonzero numFmt opaque', () => {
    const stylesXml = `<styleSheet>
      <fonts><font/></fonts><fills><fill/></fills><borders><border/></borders>
      <cellXfs><xf/><xf numFmtId="14"/><xf numFmtId="165"/></cellXfs>
    </styleSheet>`
    const worksheetXml = `<worksheet><sheetData><row r="1"><c r="A1" s="1"/><c r="B1" s="2"/></row></sheetData></worksheet>`

    const imported = importResolvedSheetFormats(worksheetXml, stylesXml)
    expect(imported.styles?.A1).toMatchObject({
      numberFormat: 'mm-dd-yy',
      persistence: { xfIndex: 1 },
    })
    expect(imported.styles?.A1?.persistence?.opaque).toBeUndefined()
    expect(imported.styles?.B1?.numberFormat).toBeUndefined()
    expect(imported.styles?.B1?.persistence).toMatchObject({ xfIndex: 2, opaque: true })
  })

  it.each([
    ['cell', '<sheetData><row r="1"><c r="A1" s="invalid"/></row></sheetData>'],
    ['row', '<sheetData><row r="1" s="9"><c r="A1"/></row></sheetData>'],
    [
      'column',
      '<cols><col min="1" max="1" style="invalid"/></cols><sheetData><row r="1"><c r="A1"/></row></sheetData>',
    ],
  ])('fails closed for a malformed or out-of-range %s xf index', (_kind, body) => {
    const stylesXml = `<styleSheet><fonts><font/></fonts><fills><fill/></fills><borders><border/></borders><cellXfs><xf/></cellXfs></styleSheet>`
    expect(() => importResolvedSheetFormats(`<worksheet>${body}</worksheet>`, stylesXml)).toThrow(
      'invalid',
    )
  })
})
