import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { applyCellEditsToXlsx, readBasicWorkbook } from '../src/gateway/xlsx-gateway'
import { buildEditFixture } from './fixture-builder'

describe('XLSX gateway format import', () => {
  it('reopens styled blank cells and resolved borders through the workbook snapshot', async () => {
    const zip = await JSZip.loadAsync(await buildEditFixture())
    zip.file(
      'xl/styles.xml',
      `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <fonts count="2"><font/><font><b/><color rgb="80112233"/></font></fonts>
      <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
      <borders count="2"><border/><border><top style="double"><color rgb="FF445566"/></top></border></borders>
      <cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="1"/></cellXfs>
    </styleSheet>`,
    )
    zip.file(
      'xl/worksheets/sheet1.xml',
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"/></row></sheetData></worksheet>`,
    )

    const imported = await readBasicWorkbook(await zip.generateAsync({ type: 'nodebuffer' }))
    expect(imported.snapshot.sheets[0]?.cells.A1).toEqual({ value: null })
    expect(imported.snapshot.sheets[0]?.styles?.A1).toMatchObject({
      bold: true,
      fontColor: '80112233',
      persistence: { xfIndex: 1 },
    })
    expect(imported.snapshot.sheets[0]?.cellBorders?.A1).toEqual({
      top: { style: 'double', color: 'FF445566' },
    })
  })

  it('resolves a nonstandard stylesheet target through the workbook relationship', async () => {
    const zip = await JSZip.loadAsync(await buildEditFixture())
    const styles = await zip.file('xl/styles.xml')!.async('string')
    zip.remove('xl/styles.xml')
    zip.file('xl/custom/styles-main.xml', styles)
    const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
    zip.file(
      'xl/_rels/workbook.xml.rels',
      rels.replace('Target="styles.xml"', 'Target="custom/styles-main.xml"'),
    )

    const imported = await readBasicWorkbook(await zip.generateAsync({ type: 'nodebuffer' }))
    expect(imported.snapshot.sheets[0]?.styles?.A1?.bold).toBe(true)
  })

  it('writes format edits back to the relationship-resolved stylesheet target', async () => {
    const zip = await JSZip.loadAsync(await buildEditFixture())
    const styles = await zip.file('xl/styles.xml')!.async('string')
    zip.remove('xl/styles.xml')
    zip.file('xl/custom/styles-main.xml', styles)
    const rels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string')
    zip.file(
      'xl/_rels/workbook.xml.rels',
      rels.replace('Target="styles.xml"', 'Target="custom/styles-main.xml"'),
    )
    const source = await zip.generateAsync({ type: 'nodebuffer' })

    const mutation = await applyCellEditsToXlsx(source, [
      {
        sheetName: 'Data',
        row: 0,
        column: 0,
        writeValue: false,
        cell: { value: null },
        style: { italic: true },
      },
    ])
    const saved = await JSZip.loadAsync(mutation.buffer)
    expect(saved.file('xl/styles.xml')).toBeNull()
    expect(await saved.file('xl/custom/styles-main.xml')!.async('string')).toContain('<i/>')
    expect((await readBasicWorkbook(mutation.buffer)).snapshot.sheets[0]?.styles?.A1).toMatchObject(
      {
        bold: true,
        italic: true,
      },
    )
  })
})
