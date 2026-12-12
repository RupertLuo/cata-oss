import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'

import {
  assembleWithJsZip,
  assertOnlyTouchedEntriesChanged,
  createBufferEntrySource,
  planCellEditsToXlsx,
  readBasicWorkbookFromSource,
} from '../src/gateway/xlsx-gateway'
import type { CellEdit, SheetVisualAddition } from '../src/gateway/xlsx-gateway'
import type { SheetEditPlan } from '../src/gateway/xlsx-sheets'
import { registerContentTypeOverride, type MutablePackage } from '../src/gateway/xlsx-drawing-add'
import {
  parseContentTypesStrict,
  parseNamespacedXml,
  parseNamespacedXmlDocument,
  parseRelationshipsPart,
} from '../src/gateway/ooxml-package-xml'
import { buildEditFixture, buildSheetsFixture } from './fixture-builder'

const ANCHOR = {
  fromRow: 1,
  fromColumn: 5,
  fromRowOffset: 0,
  fromColumnOffset: 0,
  toRow: 16,
  toColumn: 12,
  toRowOffset: 0,
  toColumnOffset: 0,
}

function chartAddition(overrides: Partial<SheetVisualAddition['chart']> = {}): SheetVisualAddition {
  return {
    sheetName: 'Data',
    anchor: ANCHOR,
    chart: {
      chartType: 'column',
      title: 'Users by <Country>',
      series: [
        {
          name: 'Users',
          categories: ['US', 'KR', 'BR'],
          values: [8, 6, 3],
          valuesRef: "'Data'!$B$2:$B$4",
          categoriesRef: "'Data'!$A$2:$A$4",
        },
      ],
      ...overrides,
    },
  }
}

class TextPackage implements MutablePackage {
  readonly entries: Map<string, string>

  constructor(entries: Record<string, string>) {
    this.entries = new Map(Object.entries(entries))
  }

  async paths(): Promise<readonly string[]> {
    return [...this.entries.keys()]
  }

  async has(path: string): Promise<boolean> {
    return this.entries.has(path)
  }

  async readText(path: string): Promise<string> {
    const value = this.entries.get(path)
    if (value === undefined) throw new Error(`missing ${path}`)
    return value
  }

  write(path: string, content: string): void {
    this.entries.set(path, content)
  }

  add(path: string, content: string): void {
    this.entries.set(path, content)
  }

  addBinary(): void {}

  remove(path: string): void {
    this.entries.delete(path)
  }
}

async function planWith(additions: SheetVisualAddition[], buffer?: Buffer) {
  const source = await createBufferEntrySource(buffer ?? (await buildEditFixture()))
  return planCellEditsToXlsx(source, [], [], [], undefined, [], [], [], [], [], null, additions)
}

describe('visual additions: fresh sheet without a drawing', () => {
  async function prefixedWorksheetFixture(
    mutate: (xml: string) => string = (xml) => xml,
  ): Promise<{ buffer: Buffer; worksheet: string }> {
    const zip = await JSZip.loadAsync(await buildEditFixture())
    const path = 'xl/worksheets/sheet1.xml'
    const worksheet = await zip.file(path)!.async('string')
    const prefixed = `${mutate(
      worksheet
        .replace(
          'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"',
          'xmlns:s="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
            'xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
        )
        .replace(/<(\/?)([A-Za-z_][\w.-]*)(?=[\s/>])/g, '<$1s:$2'),
    )}<!-- tail text </s:worksheet> -->`
    zip.file(path, prefixed)
    return { buffer: await zip.generateAsync({ type: 'nodebuffer' }), worksheet: prefixed }
  }

  it('creates chart + drawing parts and registers every relationship', async () => {
    const plan = await planWith([chartAddition()])

    // fixture already ships xl/charts/chart1.xml → new chart takes index 2
    const chartXml = plan.added.get('xl/charts/chart2.xml')
    expect(chartXml).toBeDefined()
    expect(chartXml).toContain('<a:t>Users by &lt;Country&gt;</a:t>')
    expect(chartXml).toContain('<c:barDir val="col"/>')
    expect(chartXml).toContain("<c:f>'Data'!$B$2:$B$4</c:f>")
    expect(chartXml).toContain("<c:f>'Data'!$A$2:$A$4</c:f>")
    expect(chartXml).toContain('<c:pt idx="2"><c:v>3</c:v></c:pt>')
    expect(chartXml).toContain('<c:pt idx="0"><c:v>US</c:v></c:pt>')

    const drawingXml = plan.added.get('xl/drawings/drawing1.xml')
    expect(drawingXml).toContain('<xdr:twoCellAnchor>')
    expect(drawingXml).toContain('<xdr:col>5</xdr:col>')
    expect(drawingXml).toContain('r:id="rId1"')

    const drawingRels = plan.added.get('xl/drawings/_rels/drawing1.xml.rels')
    expect(drawingRels).toContain('relationships/chart')
    expect(drawingRels).toContain('Target="../charts/chart2.xml"')

    const sheetRels = plan.added.get('xl/worksheets/_rels/sheet1.xml.rels')
    expect(sheetRels).toContain('relationships/drawing')
    expect(sheetRels).toContain('Target="../drawings/drawing1.xml"')

    const worksheet = plan.replaced.get('xl/worksheets/sheet1.xml')
    expect(worksheet).toContain('<drawing r:id="rId1"/>')
    expect(worksheet).toContain(
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
    )

    const contentTypes = plan.replaced.get('[Content_Types].xml')
    expect(contentTypes).toContain('PartName="/xl/charts/chart2.xml"')
    expect(contentTypes).toContain('drawingml.chart+xml')
    expect(contentTypes).toContain('PartName="/xl/drawings/drawing1.xml"')
  })

  it('adds the first image to a prefixed worksheet and reopens it', async () => {
    const fixture = await prefixedWorksheetFixture()
    const plan = await planWith(
      [
        {
          sheetName: 'Data',
          anchor: ANCHOR,
          image: {
            mediaType: 'image/png',
            base64:
              'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4AWP4z8Dwn4Hh/38AD/kD/dtv74kAAAAASUVORK5CYII=',
            widthPx: 2,
            heightPx: 1,
          },
        },
      ],
      fixture.buffer,
    )
    const path = 'xl/worksheets/sheet1.xml'
    const patched = plan.replaced.get(path)!
    const originalRootEnd = parseNamespacedXmlDocument(fixture.worksheet, path).rootSource
      .endTagStart
    expect(patched.startsWith(fixture.worksheet.slice(0, originalRootEnd))).toBe(true)
    const root = parseNamespacedXml(patched, path)
    const drawings = root.children.filter(
      (child) =>
        child.namespaceUri === 'http://schemas.openxmlformats.org/spreadsheetml/2006/main' &&
        child.localName === 'drawing',
    )
    expect(drawings).toHaveLength(1)
    expect(drawings[0]?.qualifiedName).toBe('s:drawing')
    expect(
      drawings[0]?.attributes.find(
        (attribute) =>
          attribute.namespaceUri ===
            'http://schemas.openxmlformats.org/officeDocument/2006/relationships' &&
          attribute.localName === 'id',
      )?.value,
    ).toBe('rId1')
    const mutation = await assembleWithJsZip(fixture.buffer, plan)
    await expect(
      readBasicWorkbookFromSource(await createBufferEntrySource(mutation.buffer)),
    ).resolves.toMatchObject({ snapshot: { sheets: [{ images: [{ width: 2, height: 1 }] }] } })
  })

  it('fails closed on a wrong or shadowed prefixed worksheet namespace', async () => {
    for (const mutate of [
      (xml: string) =>
        xml.replace(
          'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
          'urn:not-spreadsheetml',
        ),
      (xml: string) => xml.replace('<s:sheetData', '<s:sheetData xmlns:s="urn:shadow"'),
    ]) {
      const fixture = await prefixedWorksheetFixture(mutate)
      await expect(planWith([chartAddition()], fixture.buffer)).rejects.toThrow(
        /worksheet|namespace|prefix|shadow/i,
      )
    }
  })

  it('rejects a self-closing worksheet because SpreadsheetML requires sheetData', async () => {
    const zip = await JSZip.loadAsync(await buildEditFixture())
    const path = 'xl/worksheets/sheet1.xml'
    const worksheet = await zip.file(path)!.async('string')
    const document = parseNamespacedXmlDocument(worksheet, path)
    const selfClosing =
      worksheet.slice(0, document.rootSource.startTagEnd - 1) +
      '/>' +
      worksheet.slice(document.rootSource.endTagEnd)
    zip.file(path, selfClosing)

    await expect(
      planWith([chartAddition()], await zip.generateAsync({ type: 'nodebuffer' })),
    ).rejects.toThrow(/self-closing.*sheetData|required.*sheetData/i)
  })

  it('injects a nonconflicting relationship prefix into a default-namespace worksheet', async () => {
    const zip = await JSZip.loadAsync(await buildEditFixture())
    const path = 'xl/worksheets/sheet1.xml'
    zip.file(
      path,
      (await zip.file(path)!.async('string')).replace(
        '<worksheet ',
        '<worksheet xmlns:r="urn:occupied" ',
      ),
    )
    const source = await zip.generateAsync({ type: 'nodebuffer' })
    const plan = await planWith([chartAddition()], source)
    const patched = plan.replaced.get(path)!
    expect(patched).toContain(
      'xmlns:cataR1="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
    )
    const drawing = parseNamespacedXml(patched, path).children.find(
      (child) => child.localName === 'drawing',
    )
    expect(drawing?.qualifiedName).toBe('drawing')
    expect(
      drawing?.attributes.find(
        (attribute) =>
          attribute.namespaceUri ===
          'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
      )?.value,
    ).toBe('rId1')
  })

  it('pie charts omit axes and enable the legend', async () => {
    const plan = await planWith([chartAddition({ chartType: 'pie' })])
    const chartXml = plan.added.get('xl/charts/chart2.xml')
    expect(chartXml).toContain('<c:pieChart>')
    expect(chartXml).not.toContain('<c:catAx>')
    expect(chartXml).toContain('<c:legend>')
  })

  it('falls back to literal caches when range refs are absent', async () => {
    const plan = await planWith([
      chartAddition({
        series: [{ name: 'S', categories: ['a'], values: [1] }],
      }),
    ])
    const chartXml = plan.added.get('xl/charts/chart2.xml')
    expect(chartXml).toContain('<c:numLit>')
    expect(chartXml).toContain('<c:strLit>')
    expect(chartXml).not.toContain('<c:numRef>')
  })

  it('two additions share one drawing and take sequential chart parts', async () => {
    const plan = await planWith([chartAddition(), chartAddition({ chartType: 'line' })])
    expect(plan.added.get('xl/charts/chart2.xml')).toBeDefined()
    expect(plan.added.get('xl/charts/chart3.xml')).toContain('<c:lineChart>')
    const drawingXml = plan.added.get('xl/drawings/drawing1.xml')
    expect(drawingXml?.match(/<xdr:twoCellAnchor>/g)).toHaveLength(2)
    expect(plan.added.get('xl/drawings/drawing2.xml')).toBeUndefined()
    const drawingRels = plan.added.get('xl/drawings/_rels/drawing1.xml.rels')
    expect(drawingRels).toContain('Id="rId1"')
    expect(drawingRels).toContain('Id="rId2"')
  })
})

describe('visual additions: shapes and text boxes', () => {
  it('writes a shape anchor with fill, no chart part, no drawing rels', async () => {
    const plan = await planWith([
      {
        sheetName: 'Data',
        anchor: ANCHOR,
        shape: { shapeType: 'hexagon', fillColor: '#ddebf7' },
      },
    ])
    const drawingXml = plan.added.get('xl/drawings/drawing1.xml')
    expect(drawingXml).toContain('<a:prstGeom prst="hexagon">')
    expect(drawingXml).toContain('<a:srgbClr val="DDEBF7"/>')
    expect(drawingXml).not.toContain('txBox')
    expect(drawingXml).not.toContain('<xdr:txBody>')
    expect(plan.added.get('xl/charts/chart2.xml')).toBeUndefined()
    expect(plan.added.get('xl/drawings/_rels/drawing1.xml.rels')).toBeUndefined()
    // drawing part still registers in content types and the sheet rels
    expect(plan.replaced.get('[Content_Types].xml')).toContain(
      'PartName="/xl/drawings/drawing1.xml"',
    )
    expect(plan.added.get('xl/worksheets/_rels/sheet1.xml.rels')).toContain('relationships/drawing')
  })

  it('text boxes carry txBox, an outline, and the text body', async () => {
    const plan = await planWith([
      {
        sheetName: 'Data',
        anchor: ANCHOR,
        shape: { shapeType: 'rect', fillColor: '#FFFFFF', text: 'Hello <world>', isTextBox: true },
      },
    ])
    const drawingXml = plan.added.get('xl/drawings/drawing1.xml')
    expect(drawingXml).toContain('<xdr:cNvSpPr txBox="1"/>')
    expect(drawingXml).toContain('name="TextBox 2"')
    expect(drawingXml).toContain('<a:t>Hello &lt;world&gt;</a:t>')
    expect(drawingXml).toContain('<a:ln w="9525">')
  })

  it('a chart and a shape share the sheet drawing', async () => {
    const plan = await planWith([
      chartAddition(),
      { sheetName: 'Data', anchor: ANCHOR, shape: { shapeType: 'rect' } },
    ])
    const drawingXml = plan.added.get('xl/drawings/drawing1.xml')
    expect(drawingXml?.match(/<xdr:twoCellAnchor>/g)).toHaveLength(2)
    expect(drawingXml).toContain('<xdr:graphicFrame')
    expect(drawingXml).toContain('<xdr:sp macro=""')
    expect(drawingXml).toContain('<a:noFill/>')
  })

  it('writes a Cata chart ID and exact one-cell EMU extent', async () => {
    const plan = await planWith([
      {
        ...chartAddition({ drawingId: '销售图 & 1' }),
        anchor: {
          ...ANCHOR,
          kind: 'oneCell',
          widthEmu: 4_572_000,
          heightEmu: 2_743_200,
        },
      },
    ])
    const drawingXml = plan.added.get('xl/drawings/drawing1.xml')
    expect(drawingXml).toContain('<xdr:oneCellAnchor>')
    expect(drawingXml).toContain('<xdr:ext cx="4572000" cy="2743200"/>')
    expect(drawingXml).toContain('name="销售图 &amp; 1"')
    expect(drawingXml).not.toContain('<xdr:to>')
  })
})

describe('visual additions: pictures', () => {
  const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString(
    'base64',
  )

  it('writes media bytes, a Default content type, and a pic anchor', async () => {
    const plan = await planWith([
      {
        sheetName: 'Data',
        anchor: ANCHOR,
        image: { mediaType: 'image/png', base64: PNG_BASE64 },
      },
    ])
    const media = plan.addedBinary.get('xl/media/image1.png')
    expect(media).toBeDefined()
    expect(Buffer.from(media!).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    expect(plan.addedEntries).toContain('xl/media/image1.png')

    const contentTypes = plan.replaced.get('[Content_Types].xml')
    expect(contentTypes).toContain('Extension="png"')
    expect(contentTypes).toContain('ContentType="image/png"')

    const drawingXml = plan.added.get('xl/drawings/drawing1.xml')
    expect(drawingXml).toContain('<xdr:pic>')
    expect(drawingXml).toContain('r:embed="rId1"')
    const drawingRels = plan.added.get('xl/drawings/_rels/drawing1.xml.rels')
    expect(drawingRels).toContain('relationships/image')
    expect(drawingRels).toContain('Target="../media/image1.png"')
  })

  it('writes requested pixel dimensions as an exact one-cell EMU extent', async () => {
    const plan = await planWith([
      {
        sheetName: 'Data',
        anchor: ANCHOR,
        image: { mediaType: 'image/png', base64: PNG_BASE64, widthPx: 5, heightPx: 7 },
      },
    ])
    const drawingXml = plan.added.get('xl/drawings/drawing1.xml')
    expect(drawingXml).toContain('<xdr:oneCellAnchor>')
    expect(drawingXml).toContain('<xdr:ext cx="47625" cy="66675"/>')
    expect(drawingXml).not.toContain('<xdr:to>')
  })

  it('allocates the first unused media suffix without parsing huge suffixes as Number', async () => {
    const zip = await JSZip.loadAsync(await buildEditFixture())
    zip.file('xl/media/image1.png', PNG_BASE64, { base64: true })
    zip.file('xl/media/image9007199254740993.png', PNG_BASE64, { base64: true })
    const fixture = await zip.generateAsync({ type: 'nodebuffer' })
    const plan = await planWith(
      [
        {
          sheetName: 'Data',
          anchor: ANCHOR,
          image: { mediaType: 'image/png', base64: PNG_BASE64 },
        },
      ],
      fixture,
    )
    expect(plan.addedBinary.has('xl/media/image2.png')).toBe(true)
  })

  it('does not duplicate an existing Default extension declaration', async () => {
    const plan = await planWith([
      { sheetName: 'Data', anchor: ANCHOR, image: { mediaType: 'image/png', base64: PNG_BASE64 } },
      { sheetName: 'Data', anchor: ANCHOR, image: { mediaType: 'image/png', base64: PNG_BASE64 } },
    ])
    expect(plan.addedBinary.get('xl/media/image2.png')).toBeDefined()
    const contentTypes = plan.replaced.get('[Content_Types].xml')
    expect(contentTypes?.match(/Extension="png"/g)).toHaveLength(1)
  })
})

describe('visual additions: sheet with an existing drawing', () => {
  async function buildDrawingFixture(): Promise<Buffer> {
    const zip = await JSZip.loadAsync(await buildEditFixture())
    const worksheet = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    zip.file(
      'xl/worksheets/sheet1.xml',
      worksheet
        .replace(
          '<worksheet ',
          '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ',
        )
        .replace('</worksheet>', '<drawing r:id="rId9"/></worksheet>'),
    )
    zip.file(
      'xl/worksheets/_rels/sheet1.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>' +
        '</Relationships>',
    )
    zip.file(
      'xl/drawings/drawing1.xml',
      '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing">' +
        '<xdr:twoCellAnchor><xdr:graphicFrame><xdr:nvGraphicFramePr>' +
        '<xdr:cNvPr id="3" name="Chart 3"/></xdr:nvGraphicFramePr></xdr:graphicFrame></xdr:twoCellAnchor>' +
        '</xdr:wsDr>',
    )
    zip.file(
      'xl/drawings/_rels/drawing1.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
        '</Relationships>',
    )
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  }

  it('appends the anchor to the existing drawing with fresh ids', async () => {
    const plan = await planWith([chartAddition()], await buildDrawingFixture())

    expect(plan.added.get('xl/drawings/drawing1.xml')).toBeUndefined()
    const drawingXml = plan.replaced.get('xl/drawings/drawing1.xml')
    expect(drawingXml?.match(/<xdr:twoCellAnchor>/g)).toHaveLength(2)
    // first unused positive shape id (1 is reserved by the writer)
    expect(drawingXml).toContain('<xdr:cNvPr id="2" name="Chart 2"/>')
    // chart rel appended after the existing rId1
    expect(drawingXml).toContain('r:id="rId2"')
    const drawingRels = plan.replaced.get('xl/drawings/_rels/drawing1.xml.rels')
    expect(drawingRels).toContain('Id="rId2"')
    expect(drawingRels).toContain('Target="../charts/chart2.xml"')

    // worksheet keeps its single existing <drawing> element
    const worksheet = plan.replaced.get('xl/worksheets/sheet1.xml')
    expect(worksheet ?? '').not.toContain('rId10')
  })

  it('injects drawing namespaces only into the parsed root despite BOM and fake starts', async () => {
    const zip = await JSZip.loadAsync(await buildDrawingFixture())
    const path = 'xl/drawings/drawing1.xml'
    const before = `\uFEFF<!-- decoy <xdr:wsDr fake='>'> -->`
    const after = '<!-- tail <xdr:wsDr fake="start"/> -->'
    zip.file(
      path,
      before +
        '<xdr:wsDr data="&lt;xdr:wsDr fake=&quot;start&quot;&gt;" ' +
        "xmlns:xdr='http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing'>" +
        '</xdr:wsDr>' +
        after,
    )
    const source = await zip.generateAsync({ type: 'nodebuffer' })
    const plan = await planWith([chartAddition()], source)
    const patched = plan.replaced.get(path)!

    expect(patched.startsWith(before)).toBe(true)
    expect(patched.endsWith(after)).toBe(true)
    const root = parseNamespacedXml(patched, path)
    expect(root.namespaceDeclarations).toEqual(
      expect.arrayContaining([
        {
          prefix: 'a',
          uri: 'http://schemas.openxmlformats.org/drawingml/2006/main',
        },
        {
          prefix: 'r',
          uri: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
        },
      ]),
    )
    expect(root.children).toHaveLength(1)
    expect(root.children[0]).toMatchObject({
      localName: 'twoCellAnchor',
      namespaceUri: 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing',
    })
    const mutation = await assembleWithJsZip(source, plan)
    await expect(
      readBasicWorkbookFromSource(await createBufferEntrySource(mutation.buffer)),
    ).resolves.toMatchObject({ snapshot: { sheets: [{ name: 'Data' }] } })
  })

  it('expands self-closing alternate-prefix drawing and relationships roots', async () => {
    const zip = await JSZip.loadAsync(await buildDrawingFixture())
    const drawingPath = 'xl/drawings/drawing1.xml'
    const relsPath = 'xl/drawings/_rels/drawing1.xml.rels'
    const drawingBefore = `\uFEFF<!-- before <d:wsDr fake='>'/> -->`
    const drawingAfter = '<!-- after <d:wsDr/> -->'
    const relsBefore = '<!-- before <pkg:Relationships/> -->'
    const relsAfter = '<!-- after <pkg:Relationships/> -->'
    zip.file(
      drawingPath,
      drawingBefore +
        "<d:wsDr xmlns:d='http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing'/>" +
        drawingAfter,
    )
    zip.file(
      relsPath,
      relsBefore +
        '<pkg:Relationships xmlns:pkg="http://schemas.openxmlformats.org/package/2006/relationships"/>' +
        relsAfter,
    )
    const source = await zip.generateAsync({ type: 'nodebuffer' })
    const plan = await planWith([chartAddition()], source)
    const drawing = plan.replaced.get(drawingPath)!
    const relationships = plan.replaced.get(relsPath)!

    expect(drawing.startsWith(drawingBefore)).toBe(true)
    expect(drawing.endsWith(drawingAfter)).toBe(true)
    const drawingDocument = parseNamespacedXmlDocument(drawing, drawingPath)
    expect(drawingDocument.rootSource.selfClosing).toBe(false)
    expect(drawingDocument.root.children).toHaveLength(1)
    expect(drawingDocument.root.children[0]).toMatchObject({
      qualifiedName: 'd:twoCellAnchor',
      namespaceUri: 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing',
    })
    expect(relationships.startsWith(relsBefore)).toBe(true)
    expect(relationships.endsWith(relsAfter)).toBe(true)
    const relationshipDocument = parseNamespacedXmlDocument(relationships, relsPath)
    expect(relationshipDocument.rootSource.selfClosing).toBe(false)
    expect(parseRelationshipsPart(relationships, relsPath).relationships).toHaveLength(1)
    const mutation = await assembleWithJsZip(source, plan)
    await expect(
      readBasicWorkbookFromSource(await createBufferEntrySource(mutation.buffer)),
    ).resolves.toMatchObject({ snapshot: { sheets: [{ name: 'Data' }] } })
  })

  it('appends with the existing arbitrary drawing, main, and relationship prefixes', async () => {
    const sourceZip = await JSZip.loadAsync(await buildDrawingFixture())
    const path = 'xl/drawings/drawing1.xml'
    const drawingRoot =
      '<d:wsDr xmlns:d="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
      'xmlns:m="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<d:twoCellAnchor><d:graphicFrame><d:nvGraphicFramePr>' +
      '<d:cNvPr id="3" name="Chart 3"/></d:nvGraphicFramePr></d:graphicFrame></d:twoCellAnchor>' +
      '</d:wsDr>'
    const existing = `${drawingRoot}<!-- tail text </d:wsDr> -->`
    sourceZip.file(path, existing)
    const source = await sourceZip.generateAsync({ type: 'nodebuffer' })
    const plan = await planWith(
      [
        chartAddition(),
        {
          sheetName: 'Data',
          anchor: ANCHOR,
          image: {
            mediaType: 'image/png',
            base64:
              'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4AWP4z8Dwn4Hh/38AD/kD/dtv74kAAAAASUVORK5CYII=',
            widthPx: 2,
            heightPx: 1,
          },
        },
      ],
      source,
    )
    const drawing = plan.replaced.get(path)!
    expect(drawing.startsWith(drawingRoot.slice(0, drawingRoot.lastIndexOf('</d:wsDr>')))).toBe(
      true,
    )
    expect(drawing).toContain('<d:twoCellAnchor>')
    expect(drawing).toContain('<m:graphic>')
    expect(drawing).toContain('rel:id="rId2"')
    expect(drawing).toContain('<d:oneCellAnchor>')
    expect(drawing).toContain('<m:blip')
    expect(drawing).toContain('rel:embed="rId3"')
    expect(drawing).toContain('</d:wsDr>')
    expect(drawing).not.toContain('<xdr:')
    const parsedDrawing = parseNamespacedXml(drawing, path)
    expect(
      parsedDrawing.children.filter(
        (child) =>
          child.namespaceUri ===
            'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing' &&
          (child.localName === 'oneCellAnchor' || child.localName === 'twoCellAnchor'),
      ),
    ).toHaveLength(3)
    const mutation = await assembleWithJsZip(source, plan)
    await expect(
      readBasicWorkbookFromSource(await createBufferEntrySource(mutation.buffer)),
    ).resolves.toMatchObject({ snapshot: { sheets: [{ name: 'Data' }] } })
  })

  it('fails closed when a drawing namespace prefix is shadowed', async () => {
    const zip = await JSZip.loadAsync(await buildDrawingFixture())
    const path = 'xl/drawings/drawing1.xml'
    zip.file(
      path,
      '<d:wsDr xmlns:d="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
        'xmlns:m="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<d:twoCellAnchor xmlns:d="urn:shadow"><d:cNvPr id="3"/></d:twoCellAnchor></d:wsDr>',
    )
    await expect(
      planWith([chartAddition()], await zip.generateAsync({ type: 'nodebuffer' })),
    ).rejects.toThrow(/drawing|namespace|prefix|shadow/i)
  })

  it('appends an image to an existing drawing without rewriting its prior anchor or relationship', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
    const plan = await planWith(
      [
        {
          sheetName: 'Data',
          anchor: ANCHOR,
          image: {
            mediaType: 'image/png',
            base64: png,
            widthPx: 5,
            heightPx: 7,
            visualId: 'image-1',
          },
        },
      ],
      await buildDrawingFixture(),
    )
    const drawing = plan.replaced.get('xl/drawings/drawing1.xml')!
    expect(drawing).toContain(
      '<xdr:twoCellAnchor><xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr id="3" name="Chart 3"/></xdr:nvGraphicFramePr></xdr:graphicFrame></xdr:twoCellAnchor>',
    )
    expect(drawing).toContain('<xdr:cNvPr id="2" name="Cata Image image-1"/>')
    expect(drawing).toContain('<xdr:ext cx="47625" cy="66675"/>')
    const rels = plan.replaced.get('xl/drawings/_rels/drawing1.xml.rels')!
    expect(rels).toContain(
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>',
    )
    expect(rels).toContain('Id="rId2"')
    expect(rels).toContain('relationships/image')
  })

  it('recognizes single-quoted drawing relationships and rejects mixed-quote duplicate ids', async () => {
    const single = await JSZip.loadAsync(await buildDrawingFixture())
    for (const path of [
      'xl/worksheets/_rels/sheet1.xml.rels',
      'xl/drawings/_rels/drawing1.xml.rels',
    ]) {
      single.file(path, (await single.file(path)!.async('string')).replace(/"/g, "'"))
    }
    const singleFixture = await single.generateAsync({ type: 'nodebuffer' })
    const plan = await planWith([chartAddition()], singleFixture)
    expect(plan.replaced.get('xl/drawings/drawing1.xml')).toContain('name="Chart 2"')
    expect(plan.added.get('xl/drawings/drawing2.xml')).toBeUndefined()

    const duplicate = await JSZip.loadAsync(singleFixture)
    const path = 'xl/drawings/_rels/drawing1.xml.rels'
    const rels = await duplicate.file(path)!.async('string')
    duplicate.file(
      path,
      rels.replace(
        '</Relationships>',
        '<Relationship Id="rId1" Type="urn:duplicate" Target="duplicate.xml"/></Relationships>',
      ),
    )
    await expect(
      planWith([chartAddition()], await duplicate.generateAsync({ type: 'nodebuffer' })),
    ).rejects.toThrow('duplicate relationship id')
  })

  it('scans every cNvPr id across quote styles, attribute orders, and bounded values', async () => {
    const mixed = await JSZip.loadAsync(await buildDrawingFixture())
    const drawingPath = 'xl/drawings/drawing1.xml'
    const drawing = await mixed.file(drawingPath)!.async('string')
    mixed.file(
      drawingPath,
      drawing.replace(
        '<xdr:cNvPr id="3" name="Chart 3"/>',
        '<xdr:cNvPr name=\'Chart 2\' id=\'2\'/><xdr:cNvPr name="Chart 3" id="3"/>',
      ),
    )
    const plan = await planWith(
      [chartAddition()],
      await mixed.generateAsync({ type: 'nodebuffer' }),
    )
    expect(plan.replaced.get(drawingPath)).toContain('name="Chart 4"')

    for (const malformed of [
      '<xdr:cNvPr id=\'2\' name=\'A\'/><xdr:cNvPr name="B" id="2"/>',
      "<xdr:cNvPr name='Too large' id='100001'/>",
    ]) {
      const invalid = await JSZip.loadAsync(await buildDrawingFixture())
      invalid.file(
        drawingPath,
        (await invalid.file(drawingPath)!.async('string')).replace(
          '<xdr:cNvPr id="3" name="Chart 3"/>',
          malformed,
        ),
      )
      await expect(
        planWith([chartAddition()], await invalid.generateAsync({ type: 'nodebuffer' })),
      ).rejects.toThrow(/shape id|cNvPr/)
    }
  })

  it('parses strict Content Types defaults independent of quote style and attribute order', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
    const addition: SheetVisualAddition = {
      sheetName: 'Data',
      anchor: ANCHOR,
      image: { mediaType: 'image/png', base64: png, widthPx: 1, heightPx: 1 },
    }
    const single = await JSZip.loadAsync(await buildEditFixture())
    const typesPath = '[Content_Types].xml'
    single.file(
      typesPath,
      (await single.file(typesPath)!.async('string')).replace(
        '</Types>',
        "<Default ContentType='image/png' Extension='png'/></Types>",
      ),
    )
    const singlePlan = await planWith(
      [addition],
      await single.generateAsync({ type: 'nodebuffer' }),
    )
    expect(singlePlan.replaced.get(typesPath)?.match(/Extension=['"]png['"]/g)).toHaveLength(1)

    const duplicate = await JSZip.loadAsync(await buildEditFixture())
    duplicate.file(
      typesPath,
      (await duplicate.file(typesPath)!.async('string')).replace(
        '</Types>',
        '<Default Extension="png" ContentType="image/png"/>' +
          "<Default ContentType='application/octet-stream' Extension='png'/></Types>",
      ),
    )
    await expect(
      planWith([addition], await duplicate.generateAsync({ type: 'nodebuffer' })),
    ).rejects.toThrow(/Content Types|content type|duplicate/i)
  })

  it('rejects duplicate drawing relationships and targets that escape the package', async () => {
    const duplicate = await JSZip.loadAsync(await buildDrawingFixture())
    const relsPath = 'xl/worksheets/_rels/sheet1.xml.rels'
    const rels = await duplicate.file(relsPath)!.async('string')
    duplicate.file(
      relsPath,
      rels.replace(
        '</Relationships>',
        '<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing2.xml"/></Relationships>',
      ),
    )
    await expect(
      planWith([chartAddition()], await duplicate.generateAsync({ type: 'nodebuffer' })),
    ).rejects.toThrow('multiple drawing relationships')

    const traversal = await JSZip.loadAsync(await buildDrawingFixture())
    traversal.file(relsPath, rels.replace('../drawings/drawing1.xml', '../../../../evil.xml'))
    await expect(
      planWith([chartAddition()], await traversal.generateAsync({ type: 'nodebuffer' })),
    ).rejects.toThrow('unsafe drawing relationship target')
  })

  it('reuses legal alternate prefixes in Content Types and package relationships', async () => {
    const zip = await JSZip.loadAsync(await buildDrawingFixture())
    const typesPath = '[Content_Types].xml'
    const contentTypes = await zip.file(typesPath)!.async('string')
    zip.file(
      typesPath,
      contentTypes
        .replace(
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
          '<ct:Types xmlns:ct="http://schemas.openxmlformats.org/package/2006/content-types">',
        )
        .replaceAll('<Default ', '<ct:Default ')
        .replaceAll('<Override ', '<ct:Override ')
        .replace('</Types>', '</ct:Types><!-- tail text </ct:Types> -->'),
    )
    for (const relsPath of [
      'xl/worksheets/_rels/sheet1.xml.rels',
      'xl/drawings/_rels/drawing1.xml.rels',
    ]) {
      const rels = await zip.file(relsPath)!.async('string')
      zip.file(
        relsPath,
        rels
          .replace(
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
            '<pkg:Relationships xmlns:pkg="http://schemas.openxmlformats.org/package/2006/relationships">',
          )
          .replaceAll('<Relationship ', '<pkg:Relationship ')
          .replace(
            '</Relationships>',
            '</pkg:Relationships><!-- tail text </pkg:Relationships> -->',
          ),
      )
    }
    const plan = await planWith([chartAddition()], await zip.generateAsync({ type: 'nodebuffer' }))
    expect(plan.added.get('xl/drawings/drawing2.xml')).toBeUndefined()
    expect(plan.replaced.get('xl/drawings/drawing1.xml')).toContain('name="Chart 2"')
    expect(plan.replaced.get(typesPath)).toContain('</ct:Types>')
    expect(
      parseContentTypesStrict(plan.replaced.get(typesPath)!).overrides.get('/xl/charts/chart2.xml'),
    ).toBe('application/vnd.openxmlformats-officedocument.drawingml.chart+xml')
    expect(
      parseRelationshipsPart(
        plan.replaced.get('xl/drawings/_rels/drawing1.xml.rels')!,
        'xl/drawings/_rels/drawing1.xml.rels',
      ).relationships.map((relationship) => relationship.id),
    ).toEqual(['rId1', 'rId2'])
  })

  it('expands a self-closing alternate-prefix Content Types root', async () => {
    const path = '[Content_Types].xml'
    const before = `\uFEFF<!-- fake <ct:Types bogus='>'/> -->`
    const after = '<!-- tail <ct:Types/> -->'
    const pkg = new TextPackage({
      [path]:
        before +
        "<ct:Types xmlns:ct='http://schemas.openxmlformats.org/package/2006/content-types'/>" +
        after,
    })
    const touched = new Set<string>()
    const original = await pkg.readText(path)
    const originalDocument = parseNamespacedXmlDocument(original, path)
    expect(originalDocument.rootSource.selfClosing).toBe(true)
    expect(originalDocument.rootSource.startTagSlash).toBe(original.indexOf('/>', before.length))

    await registerContentTypeOverride(
      pkg,
      'xl/charts/chart2.xml',
      'application/vnd.openxmlformats-officedocument.drawingml.chart+xml',
      touched,
    )

    const patched = await pkg.readText(path)
    expect(patched.startsWith(before)).toBe(true)
    expect(patched.endsWith(after)).toBe(true)
    const document = parseNamespacedXmlDocument(patched, path)
    expect(document.rootSource.selfClosing).toBe(false)
    expect(document.root.children).toHaveLength(1)
    expect(parseContentTypesStrict(patched).overrides.get('/xl/charts/chart2.xml')).toBe(
      'application/vnd.openxmlformats-officedocument.drawingml.chart+xml',
    )
    expect(touched).toEqual(new Set([path]))
  })

  it('fails closed on wrong OPC namespaces, shadow registrations, and dangerous structure', async () => {
    const typesPath = '[Content_Types].xml'
    const cases = [
      (xml: string) =>
        xml.replace(
          'http://schemas.openxmlformats.org/package/2006/content-types',
          'urn:not-opc-content-types',
        ),
      (xml: string) =>
        xml.replace('<Default ', '<evil:Default xmlns:evil="urn:not-opc-content-types" '),
      (xml: string) => xml.replace('<Types ', '<!DOCTYPE Types [<!ENTITY bomb "x">]><Types '),
      (xml: string) => xml.replace('</Types>', '<Unknown/></Types>'),
      (xml: string) => xml + xml.replace(/^<\?xml[^?]*\?>\s*/, ''),
    ]
    for (const mutate of cases) {
      const zip = await JSZip.loadAsync(await buildDrawingFixture())
      zip.file(typesPath, mutate(await zip.file(typesPath)!.async('string')))
      await expect(
        planWith([chartAddition()], await zip.generateAsync({ type: 'nodebuffer' })),
      ).rejects.toThrow(/Content Types|content type|namespace|unsupported|dangerous|malformed/i)
    }

    for (const mutate of [
      (xml: string) =>
        xml.replace(
          'http://schemas.openxmlformats.org/package/2006/relationships',
          'urn:not-opc-relationships',
        ),
      (xml: string) => xml.replace('<Relationship ', '<evil:Relationship xmlns:evil="urn:evil" '),
    ]) {
      const zip = await JSZip.loadAsync(await buildDrawingFixture())
      const path = 'xl/worksheets/_rels/sheet1.xml.rels'
      zip.file(path, mutate(await zip.file(path)!.async('string')))
      await expect(
        planWith([chartAddition()], await zip.generateAsync({ type: 'nodebuffer' })),
      ).rejects.toThrow(/relationship|namespace|unsupported|malformed/i)
    }
  })

  it('explicitly rejects processing instructions and CDATA in append-only OPC roots', () => {
    expect(() =>
      parseContentTypesStrict(
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<?tail fake="</Types>"?></Types>',
      ),
    ).toThrow(/unsupported|malformed/i)
    expect(() =>
      parseRelationshipsPart(
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<![CDATA[</Relationships>]]></Relationships>',
        'tail.rels',
      ),
    ).toThrow(/unsupported|malformed/i)
  })
})

describe('visual additions: sheets created in the same save', () => {
  const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString(
    'base64',
  )

  function sheetPlanWith(additions: SheetEditPlan['additions']): SheetEditPlan {
    return {
      renames: [],
      additions,
      removals: [],
      order: ['Data', 'Other', 'My Sheet', ...additions.map((addition) => addition.name)],
    }
  }

  async function saveWithSheetPlan(
    additions: SheetVisualAddition[],
    sheetPlan: SheetEditPlan,
    edits: CellEdit[] = [],
  ) {
    const source = await buildSheetsFixture()
    const plan = await planCellEditsToXlsx(
      await createBufferEntrySource(source),
      edits,
      [],
      [],
      sheetPlan,
      [],
      [],
      [],
      [],
      [],
      null,
      additions,
    )
    const mutation = await assembleWithJsZip(source, plan)
    assertOnlyTouchedEntriesChanged(mutation)
    return mutation
  }

  async function entryText(buffer: Buffer, path: string): Promise<string> {
    const zip = await JSZip.loadAsync(buffer)
    return zip.file(path)?.async('text') ?? Promise.resolve('')
  }

  it('chart on an added sheet: parts, rels, and overrides land on the new part', async () => {
    const mutation = await saveWithSheetPlan(
      [{ ...chartAddition(), sheetName: 'Extra' }],
      sheetPlanWith([{ name: 'Extra' }]),
      [{ sheetName: 'Extra', row: 0, column: 0, writeValue: true, cell: { value: 3 } }],
    )

    const workbook = await entryText(mutation.buffer, 'xl/workbook.xml')
    expect(workbook).toContain('<sheet name="Extra" sheetId="4" r:id="rId6"/>')
    const workbookRels = await entryText(mutation.buffer, 'xl/_rels/workbook.xml.rels')
    expect(workbookRels).toContain('Id="rId6"')
    expect(workbookRels).toContain('Target="worksheets/sheet4.xml"')

    // the edit and the drawing element both survive on the minimal new part,
    // with <drawing> after sheetData per CT_Worksheet order
    const worksheet = await entryText(mutation.buffer, 'xl/worksheets/sheet4.xml')
    expect(worksheet).toContain('<c r="A1"><v>3</v></c>')
    expect(worksheet).toMatch(/<\/sheetData><drawing r:id="rId1"\/><\/worksheet>$/)

    const sheetRels = await entryText(mutation.buffer, 'xl/worksheets/_rels/sheet4.xml.rels')
    expect(sheetRels).toContain('relationships/drawing')
    expect(sheetRels).toContain('Target="../drawings/drawing1.xml"')

    const drawingXml = await entryText(mutation.buffer, 'xl/drawings/drawing1.xml')
    expect(drawingXml).toContain('<xdr:twoCellAnchor>')
    expect(drawingXml).toContain('<xdr:graphicFrame')
    const drawingRels = await entryText(mutation.buffer, 'xl/drawings/_rels/drawing1.xml.rels')
    expect(drawingRels).toContain('relationships/chart')
    expect(drawingRels).toContain('Target="../charts/chart2.xml"')
    const chartXml = await entryText(mutation.buffer, 'xl/charts/chart2.xml')
    expect(chartXml).toContain('<c:barDir val="col"/>')

    const contentTypes = await entryText(mutation.buffer, '[Content_Types].xml')
    expect(contentTypes).toContain('PartName="/xl/worksheets/sheet4.xml"')
    expect(contentTypes).toContain('PartName="/xl/drawings/drawing1.xml"')
    expect(contentTypes).toContain('PartName="/xl/charts/chart2.xml"')
  })

  it('shape on an added sheet without cell edits', async () => {
    const mutation = await saveWithSheetPlan(
      [
        {
          sheetName: 'Extra',
          anchor: ANCHOR,
          shape: { shapeType: 'hexagon', fillColor: '#ddebf7' },
        },
      ],
      sheetPlanWith([{ name: 'Extra' }]),
    )
    const worksheet = await entryText(mutation.buffer, 'xl/worksheets/sheet4.xml')
    expect(worksheet).toMatch(/<sheetData\/><drawing r:id="rId1"\/><\/worksheet>$/)
    const drawingXml = await entryText(mutation.buffer, 'xl/drawings/drawing1.xml')
    expect(drawingXml).toContain('<a:prstGeom prst="hexagon">')
    expect(drawingXml).toContain('<a:srgbClr val="DDEBF7"/>')
    expect(await entryText(mutation.buffer, '[Content_Types].xml')).toContain(
      'PartName="/xl/drawings/drawing1.xml"',
    )
  })

  it('image on an added sheet writes media bytes and the Default extension', async () => {
    const mutation = await saveWithSheetPlan(
      [
        {
          sheetName: 'Extra',
          anchor: ANCHOR,
          image: { mediaType: 'image/png', base64: PNG_BASE64 },
        },
      ],
      sheetPlanWith([{ name: 'Extra' }]),
    )
    expect(mutation.addedEntries).toContain('xl/media/image1.png')
    const zip = await JSZip.loadAsync(mutation.buffer)
    const media = await zip.file('xl/media/image1.png')!.async('nodebuffer')
    expect(media.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const contentTypes = await entryText(mutation.buffer, '[Content_Types].xml')
    expect(contentTypes).toContain('Extension="png"')
    const drawingXml = await entryText(mutation.buffer, 'xl/drawings/drawing1.xml')
    expect(drawingXml).toContain('<xdr:pic>')
    expect(drawingXml).toContain('r:embed="rId1"')
    const drawingRels = await entryText(mutation.buffer, 'xl/drawings/_rels/drawing1.xml.rels')
    expect(drawingRels).toContain('Target="../media/image1.png"')
    expect(await entryText(mutation.buffer, 'xl/worksheets/sheet4.xml')).toContain(
      '<drawing r:id="rId1"/>',
    )
  })

  it('chart on a duplicated sheet: clone keeps its content and gains the drawing', async () => {
    const mutation = await saveWithSheetPlan([{ ...chartAddition(), sheetName: 'Data Copy' }], {
      renames: [],
      additions: [{ name: 'Data Copy', sourceSheetName: 'Data' }],
      removals: [],
      order: ['Data', 'Data Copy', 'Other', 'My Sheet'],
    })
    const copy = await entryText(mutation.buffer, 'xl/worksheets/sheet4.xml')
    expect(copy).toContain("<f>'My Sheet'!A1*2</f>")
    expect(copy).toContain('<drawing r:id="rId1"/>')
    // the source part stays byte-untouched
    expect(mutation.touchedEntries).not.toContain('xl/worksheets/sheet1.xml')
    expect(await entryText(mutation.buffer, 'xl/worksheets/sheet1.xml')).not.toContain('<drawing')
    const sheetRels = await entryText(mutation.buffer, 'xl/worksheets/_rels/sheet4.xml.rels')
    expect(sheetRels).toContain('Target="../drawings/drawing1.xml"')
    const drawingRels = await entryText(mutation.buffer, 'xl/drawings/_rels/drawing1.xml.rels')
    expect(drawingRels).toContain('Target="../charts/chart2.xml"')
    expect(await entryText(mutation.buffer, 'xl/charts/chart2.xml')).toContain(
      '<c:barDir val="col"/>',
    )
    const workbook = await entryText(mutation.buffer, 'xl/workbook.xml')
    expect(workbook).toContain('<sheet name="Data Copy" sheetId="4" r:id="rId6"/>')
  })
})
