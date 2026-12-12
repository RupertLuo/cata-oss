import { XMLParser, XMLValidator } from 'fast-xml-parser'

export const CONTENT_TYPES_NAMESPACE =
  'http://schemas.openxmlformats.org/package/2006/content-types'
export const PACKAGE_RELATIONSHIPS_NAMESPACE =
  'http://schemas.openxmlformats.org/package/2006/relationships'

export interface NamespacedXmlAttribute {
  readonly namespaceUri: string | undefined
  readonly localName: string
  readonly value: string
}

export interface NamespacedXmlElement {
  readonly namespaceUri: string | undefined
  readonly localName: string
  readonly qualifiedName: string
  readonly prefix: string
  readonly namespaceDeclarations: readonly { readonly prefix: string; readonly uri: string }[]
  readonly attributes: readonly NamespacedXmlAttribute[]
  readonly children: readonly NamespacedXmlElement[]
  readonly text: string
}

export interface XmlComplexityLimits {
  readonly maximumDepth: number
  readonly maximumElements: number
}

export interface XmlElementSourceOffsets {
  readonly qualifiedName: string
  readonly startTagStart: number
  readonly startTagEnd: number
  readonly selfClosing: boolean
  readonly startTagSlash: number | undefined
  readonly endTagStart: number
  readonly endTagEnd: number
}

export interface ParsedNamespacedXmlDocument {
  readonly root: NamespacedXmlElement
  readonly rootSource: XmlElementSourceOffsets
  readonly directChildSources: readonly XmlElementSourceOffsets[]
}

const DEFAULT_XML_LIMITS: XmlComplexityLimits = {
  maximumDepth: 128,
  maximumElements: 200_000,
}

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  removeNSPrefix: false,
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
})

interface MutableXmlElement {
  namespaceUri: string | undefined
  localName: string
  qualifiedName: string
  prefix: string
  namespaceDeclarations: { prefix: string; uri: string }[]
  attributes: NamespacedXmlAttribute[]
  children: MutableXmlElement[]
  text: string
}

interface BuildFrame {
  readonly nodes: readonly Record<string, unknown>[]
  index: number
  readonly namespaces: ReadonlyMap<string, string>
  readonly depth: number
  readonly output: MutableXmlElement[]
  readonly owner?: MutableXmlElement | undefined
}

export function parseNamespacedXml(
  xml: string,
  path: string,
  limits: XmlComplexityLimits = DEFAULT_XML_LIMITS,
): NamespacedXmlElement {
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(xml)) throw new Error(`${path} contains dangerous XML`)
  preflightXmlComplexity(xml, path, limits)
  let validation: ReturnType<typeof XMLValidator.validate>
  try {
    validation = XMLValidator.validate(xml)
  } catch (error) {
    if (/nested tags/i.test(error instanceof Error ? error.message : String(error))) {
      throw new Error(`${path} exceeds the XML depth limit`, { cause: error })
    }
    throw new Error(`${path} is malformed XML`, { cause: error })
  }
  if (validation !== true) throw new Error(`${path} is malformed XML`)
  let parsed: unknown
  try {
    parsed = parser.parse(xml)
  } catch (error) {
    if (/nested tags/i.test(error instanceof Error ? error.message : String(error))) {
      throw new Error(`${path} exceeds the XML depth limit`, { cause: error })
    }
    throw new Error(`${path} is malformed XML`, { cause: error })
  }
  if (!Array.isArray(parsed)) throw new Error(`${path} has an unsupported XML shape`)
  const roots: MutableXmlElement[] = []
  const stack: BuildFrame[] = [
    {
      nodes: parsed as readonly Record<string, unknown>[],
      index: 0,
      namespaces: new Map(),
      depth: 0,
      output: roots,
    },
  ]
  let elementCount = 0
  while (stack.length > 0) {
    const frame = stack.at(-1)!
    if (frame.index >= frame.nodes.length) {
      stack.pop()
      continue
    }
    const node = frame.nodes[frame.index++]!
    const elementKeys = Object.keys(node).filter(
      (name) => name !== ':@' && name !== '#text' && name !== '#comment' && !name.startsWith('?'),
    )
    if (elementKeys.length === 0) {
      const text = node['#text']
      if (text !== undefined) {
        if (typeof text !== 'string') throw new Error(`${path} has unsupported XML text`)
        if (frame.owner === undefined) {
          if (text.trim().length > 0) throw new Error(`${path} has text outside its XML root`)
        } else {
          frame.owner.text += text
        }
      }
      const processingInstructions = Object.keys(node).filter((name) => name.startsWith('?'))
      if (
        processingInstructions.some((name) => name !== '?xml') ||
        (node[':@'] !== undefined && !processingInstructions.includes('?xml'))
      ) {
        throw new Error(`${path} has unsupported XML structure`)
      }
      continue
    }
    if (elementKeys.length !== 1) throw new Error(`${path} has unsupported XML structure`)
    const qualifiedName = elementKeys[0]!
    const depth = frame.depth + 1
    elementCount += 1
    if (depth > limits.maximumDepth) throw new Error(`${path} exceeds the XML depth limit`)
    if (elementCount > limits.maximumElements)
      throw new Error(`${path} exceeds the XML element limit`)
    const rawAttributes = (node[':@'] ?? {}) as Record<string, unknown>
    const namespaces = new Map(frame.namespaces)
    const namespaceDeclarations: { prefix: string; uri: string }[] = []
    for (const [name, raw] of Object.entries(rawAttributes)) {
      if (typeof raw !== 'string') throw new Error(`${path} has a non-string XML attribute`)
      if (name === 'xmlns') {
        namespaces.set('', raw)
        namespaceDeclarations.push({ prefix: '', uri: raw })
      } else if (name.startsWith('xmlns:')) {
        namespaces.set(name.slice(6), raw)
        namespaceDeclarations.push({ prefix: name.slice(6), uri: raw })
      }
    }
    const resolvedName = resolveQualifiedName(qualifiedName, namespaces, true, path)
    const attributes: NamespacedXmlAttribute[] = []
    const expandedAttributes = new Set<string>()
    for (const [qualifiedAttribute, raw] of Object.entries(rawAttributes)) {
      if (qualifiedAttribute === 'xmlns' || qualifiedAttribute.startsWith('xmlns:')) continue
      const attributeName = resolveQualifiedName(qualifiedAttribute, namespaces, false, path)
      const expanded = `${attributeName.namespaceUri ?? ''}\0${attributeName.localName}`
      if (expandedAttributes.has(expanded)) throw new Error(`${path} has a duplicate XML attribute`)
      expandedAttributes.add(expanded)
      attributes.push({ ...attributeName, value: String(raw) })
    }
    const rawChildren = node[qualifiedName]
    if (!Array.isArray(rawChildren)) throw new Error(`${path} has an unsupported XML element`)
    const element: MutableXmlElement = {
      ...resolvedName,
      qualifiedName,
      prefix: prefixOf(qualifiedName),
      namespaceDeclarations,
      attributes,
      children: [],
      text: '',
    }
    frame.output.push(element)
    stack.push({
      nodes: rawChildren as readonly Record<string, unknown>[],
      index: 0,
      namespaces,
      depth,
      output: element.children,
      owner: element,
    })
  }
  if (roots.length !== 1) throw new Error(`${path} must contain exactly one XML root`)
  return roots[0]!
}

export function parseNamespacedXmlDocument(
  xml: string,
  path: string,
  limits: XmlComplexityLimits = DEFAULT_XML_LIMITS,
): ParsedNamespacedXmlDocument {
  const root = parseNamespacedXml(xml, path, limits)
  const source = scanRootSourceOffsets(xml, path)
  if (
    source.rootSource.qualifiedName !== root.qualifiedName ||
    source.directChildSources.length !== root.children.length ||
    source.directChildSources.some(
      (child, index) => child.qualifiedName !== root.children[index]?.qualifiedName,
    )
  ) {
    throw new Error(`${path} has inconsistent parsed XML source offsets`)
  }
  return { root, ...source }
}

interface MutableElementSourceOffsets {
  qualifiedName: string
  startTagStart: number
  startTagEnd: number
  selfClosing: boolean
  startTagSlash: number | undefined
  endTagStart: number
  endTagEnd: number
}

function scanRootSourceOffsets(
  xml: string,
  path: string,
): {
  rootSource: XmlElementSourceOffsets
  directChildSources: readonly XmlElementSourceOffsets[]
} {
  const stack: MutableElementSourceOffsets[] = []
  const directChildSources: MutableElementSourceOffsets[] = []
  let rootSource: MutableElementSourceOffsets | undefined
  let offset = 0
  while (offset < xml.length) {
    const open = xml.indexOf('<', offset)
    if (open < 0) break
    if (xml.startsWith('<!--', open)) {
      const close = xml.indexOf('-->', open + 4)
      if (close < 0) throw new Error(`${path} is malformed XML`)
      offset = close + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', open)) {
      const close = xml.indexOf(']]>', open + 9)
      if (close < 0) throw new Error(`${path} is malformed XML`)
      offset = close + 3
      continue
    }
    if (xml.startsWith('<?', open)) {
      const close = xml.indexOf('?>', open + 2)
      if (close < 0) throw new Error(`${path} is malformed XML`)
      offset = close + 2
      continue
    }
    const close = findMarkupEnd(xml, open + 1)
    if (close < 0) throw new Error(`${path} is malformed XML`)
    let cursor = open + 1
    while (/\s/.test(xml[cursor] ?? '')) cursor += 1
    const isClosing = xml[cursor] === '/'
    if (isClosing) cursor += 1
    const nameStart = cursor
    while (!/[\s/>]/.test(xml[cursor] ?? '>')) cursor += 1
    const qualifiedName = xml.slice(nameStart, cursor)
    if (qualifiedName.length === 0 || qualifiedName.startsWith('!')) {
      throw new Error(`${path} has unsupported XML markup`)
    }
    if (isClosing) {
      const current = stack.pop()
      if (current === undefined || current.qualifiedName !== qualifiedName) {
        throw new Error(`${path} has mismatched XML source tags`)
      }
      current.endTagStart = open
      current.endTagEnd = close + 1
    } else {
      let beforeClose = close - 1
      while (/\s/.test(xml[beforeClose] ?? '')) beforeClose -= 1
      const selfClosing = xml[beforeClose] === '/'
      const current: MutableElementSourceOffsets = {
        qualifiedName,
        startTagStart: open,
        startTagEnd: close + 1,
        selfClosing,
        startTagSlash: selfClosing ? beforeClose : undefined,
        endTagStart: selfClosing ? open : -1,
        endTagEnd: selfClosing ? close + 1 : -1,
      }
      if (stack.length === 0) {
        if (rootSource !== undefined) throw new Error(`${path} must contain exactly one XML root`)
        rootSource = current
      } else if (stack.length === 1) {
        directChildSources.push(current)
      }
      if (!selfClosing) stack.push(current)
    }
    offset = close + 1
  }
  if (
    rootSource === undefined ||
    stack.length !== 0 ||
    (rootSource.selfClosing
      ? rootSource.startTagSlash === undefined ||
        rootSource.startTagSlash < rootSource.startTagStart ||
        rootSource.startTagSlash >= rootSource.startTagEnd ||
        rootSource.endTagStart !== rootSource.startTagStart ||
        rootSource.endTagEnd !== rootSource.startTagEnd
      : rootSource.startTagSlash !== undefined ||
        rootSource.endTagStart < rootSource.startTagEnd ||
        rootSource.endTagEnd <= rootSource.endTagStart)
  ) {
    throw new Error(`${path} has incomplete XML root source offsets`)
  }
  return { rootSource, directChildSources }
}

export function appendXmlRootChild(
  xml: string,
  source: XmlElementSourceOffsets,
  child: string,
  path: string,
): string {
  if (source.selfClosing) {
    const slash = source.startTagSlash
    if (
      slash === undefined ||
      slash < source.startTagStart ||
      slash >= source.startTagEnd ||
      xml[slash] !== '/'
    ) {
      throw new Error(`${path} has inconsistent self-closing root offsets`)
    }
    return (
      xml.slice(0, slash) +
      xml.slice(slash + 1, source.startTagEnd) +
      child +
      `</${source.qualifiedName}>` +
      xml.slice(source.startTagEnd)
    )
  }
  if (
    source.endTagStart < source.startTagEnd ||
    source.endTagEnd <= source.endTagStart ||
    !xml.slice(source.endTagStart, source.endTagEnd).startsWith(`</${source.qualifiedName}`) ||
    xml[source.endTagEnd - 1] !== '>'
  ) {
    throw new Error(`${path} has inconsistent root end-tag offsets`)
  }
  return xml.slice(0, source.endTagStart) + child + xml.slice(source.endTagStart)
}

function preflightXmlComplexity(xml: string, path: string, limits: XmlComplexityLimits): void {
  let offset = 0
  let depth = 0
  let elements = 0
  while (offset < xml.length) {
    const open = xml.indexOf('<', offset)
    if (open < 0) break
    if (xml.startsWith('<!--', open)) {
      const close = xml.indexOf('-->', open + 4)
      if (close < 0) throw new Error(`${path} is malformed XML`)
      offset = close + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', open)) {
      const close = xml.indexOf(']]>', open + 9)
      if (close < 0) throw new Error(`${path} is malformed XML`)
      offset = close + 3
      continue
    }
    if (xml.startsWith('<?', open)) {
      const close = xml.indexOf('?>', open + 2)
      if (close < 0) throw new Error(`${path} is malformed XML`)
      offset = close + 2
      continue
    }
    const close = findMarkupEnd(xml, open + 1)
    if (close < 0) throw new Error(`${path} is malformed XML`)
    let cursor = open + 1
    while (/\s/.test(xml[cursor] ?? '')) cursor += 1
    if (xml[cursor] === '/') {
      depth -= 1
      if (depth < 0) throw new Error(`${path} is malformed XML`)
    } else if (xml[cursor] !== '!') {
      elements += 1
      if (elements > limits.maximumElements) {
        throw new Error(`${path} exceeds the XML element limit`)
      }
      let beforeClose = close - 1
      while (/\s/.test(xml[beforeClose] ?? '')) beforeClose -= 1
      if (xml[beforeClose] !== '/') {
        depth += 1
        if (depth > limits.maximumDepth) throw new Error(`${path} exceeds the XML depth limit`)
      }
    }
    offset = close + 1
  }
}

function findMarkupEnd(xml: string, from: number): number {
  let quote = ''
  for (let offset = from; offset < xml.length; offset += 1) {
    const character = xml[offset]!
    if (quote.length > 0) {
      if (character === quote) quote = ''
    } else if (character === '"' || character === "'") {
      quote = character
    } else if (character === '>') {
      return offset
    }
  }
  return -1
}

function resolveQualifiedName(
  qualifiedName: string,
  namespaces: ReadonlyMap<string, string>,
  useDefault: boolean,
  _path: string,
): { namespaceUri: string | undefined; localName: string } {
  const colon = qualifiedName.indexOf(':')
  if (colon < 0) {
    return {
      namespaceUri: useDefault ? namespaces.get('') : undefined,
      localName: qualifiedName,
    }
  }
  const prefix = qualifiedName.slice(0, colon)
  const namespaceUri =
    prefix === 'xml' ? 'http://www.w3.org/XML/1998/namespace' : namespaces.get(prefix)
  return {
    namespaceUri: namespaceUri ?? `urn:cata:unresolved-namespace-prefix:${prefix}`,
    localName: qualifiedName.slice(colon + 1),
  }
}

function prefixOf(qualifiedName: string): string {
  const colon = qualifiedName.indexOf(':')
  return colon < 0 ? '' : qualifiedName.slice(0, colon)
}

function unqualifiedAttributes(
  element: NamespacedXmlElement,
  allowed: ReadonlySet<string>,
  path: string,
): ReadonlyMap<string, string> {
  const result = new Map<string, string>()
  for (const attribute of element.attributes) {
    if (attribute.namespaceUri !== undefined || !allowed.has(attribute.localName)) {
      throw new Error(`${path} contains an unsupported XML attribute`)
    }
    result.set(attribute.localName, attribute.value)
  }
  return result
}

function assertWhitespaceOnly(element: NamespacedXmlElement, path: string): void {
  if (element.text.trim().length > 0) throw new Error(`${path} contains unsupported XML text`)
}

export interface ContentTypeRegistrations {
  readonly defaults: ReadonlyMap<string, string>
  readonly overrides: ReadonlyMap<string, string>
  readonly rootQualifiedName: string
  readonly registrationQualifiedPrefix: string
  readonly rootSource: XmlElementSourceOffsets
}

export function parseContentTypesStrict(xml: string): ContentTypeRegistrations {
  const path = '[Content_Types].xml'
  let document: ParsedNamespacedXmlDocument
  try {
    document = parseNamespacedXmlDocument(xml, path)
  } catch (error) {
    throw new Error(
      `${path} is malformed: ${error instanceof Error ? error.message : String(error)}`,
      {
        cause: error,
      },
    )
  }
  const root = document.root
  if (root.namespaceUri !== CONTENT_TYPES_NAMESPACE || root.localName !== 'Types') {
    throw new Error(`${path} has an unrecognized content types namespace`)
  }
  if (root.attributes.length > 0) throw new Error(`${path} has unsupported root attributes`)
  assertWhitespaceOnly(root, path)
  const defaults = new Map<string, string>()
  const overrides = new Map<string, string>()
  for (const child of root.children) {
    if (
      child.namespaceUri !== CONTENT_TYPES_NAMESPACE ||
      (child.localName !== 'Default' && child.localName !== 'Override')
    ) {
      throw new Error(`${path} contains an unsupported registration namespace or element`)
    }
    if (child.children.length > 0) throw new Error(`${path} contains a nested registration`)
    assertWhitespaceOnly(child, path)
    if (child.localName === 'Default') {
      const attributes = unqualifiedAttributes(child, new Set(['Extension', 'ContentType']), path)
      const rawExtension = attributes.get('Extension')
      const contentType = attributes.get('ContentType')
      if (rawExtension === undefined || !/^[A-Za-z0-9]+$/.test(rawExtension)) {
        throw new Error(`${path} contains a malformed Default extension`)
      }
      if (contentType === undefined || contentType.length === 0) {
        throw new Error(`${path} contains a registration without ContentType`)
      }
      const extension = rawExtension.toLocaleLowerCase('en-US')
      if (defaults.has(extension))
        throw new Error(`${path} contains duplicate extension ${extension}`)
      defaults.set(extension, contentType)
    } else {
      const attributes = unqualifiedAttributes(child, new Set(['PartName', 'ContentType']), path)
      const partName = attributes.get('PartName')
      const contentType = attributes.get('ContentType')
      if (partName === undefined || !partName.startsWith('/')) {
        throw new Error(`${path} contains a malformed Override part name`)
      }
      if (contentType === undefined || contentType.length === 0) {
        throw new Error(`${path} contains a registration without ContentType`)
      }
      if (overrides.has(partName))
        throw new Error(`${path} contains duplicate override ${partName}`)
      overrides.set(partName, contentType)
    }
  }
  return {
    defaults,
    overrides,
    rootQualifiedName: root.qualifiedName,
    registrationQualifiedPrefix: root.prefix.length === 0 ? '' : `${root.prefix}:`,
    rootSource: document.rootSource,
  }
}

export interface PackageRelationship {
  readonly id: string
  readonly type: string
  readonly target: string
  readonly targetMode?: string | undefined
}

export interface ParsedRelationshipsPart {
  readonly relationships: readonly PackageRelationship[]
  readonly rootQualifiedName: string
  readonly relationshipQualifiedName: string
  readonly rootSource: XmlElementSourceOffsets
}

export function parseRelationshipsPart(xml: string, path: string): ParsedRelationshipsPart {
  const document = parseNamespacedXmlDocument(xml, path)
  const root = document.root
  if (root.namespaceUri !== PACKAGE_RELATIONSHIPS_NAMESPACE || root.localName !== 'Relationships') {
    throw new Error(`${path} has an unrecognized relationships namespace`)
  }
  if (root.attributes.length > 0) throw new Error(`${path} has unsupported root attributes`)
  assertWhitespaceOnly(root, path)
  const ids = new Set<string>()
  const relationships: PackageRelationship[] = []
  for (const child of root.children) {
    if (
      child.namespaceUri !== PACKAGE_RELATIONSHIPS_NAMESPACE ||
      child.localName !== 'Relationship'
    ) {
      throw new Error(`${path} contains an unsupported relationship namespace or element`)
    }
    if (child.children.length > 0) throw new Error(`${path} contains a nested relationship`)
    assertWhitespaceOnly(child, path)
    const attributes = unqualifiedAttributes(
      child,
      new Set(['Id', 'Type', 'Target', 'TargetMode']),
      path,
    )
    const id = attributes.get('Id')
    const type = attributes.get('Type')
    const target = attributes.get('Target')
    const targetMode = attributes.get('TargetMode')
    if (id === undefined || type === undefined || target === undefined) {
      throw new Error(`${path} contains an unsupported relationship`)
    }
    if (ids.has(id)) throw new Error(`${path} contains duplicate relationship id ${id}`)
    ids.add(id)
    relationships.push({ id, type, target, ...(targetMode === undefined ? {} : { targetMode }) })
  }
  return {
    relationships,
    rootQualifiedName: root.qualifiedName,
    relationshipQualifiedName:
      root.prefix.length === 0 ? 'Relationship' : `${root.prefix}:Relationship`,
    rootSource: document.rootSource,
  }
}

export function parseRelationshipsStrict(
  xml: string,
  path: string,
): readonly PackageRelationship[] {
  return parseRelationshipsPart(xml, path).relationships
}
