import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import JSZip from 'jszip'

function countMatches(value, pattern) {
  return value.match(pattern)?.length ?? 0
}

export async function inspectWordDocument(filePath) {
  const bytes = await readFile(filePath)
  const zip = await JSZip.loadAsync(bytes)
  const documentPart = zip.file('word/document.xml')
  if (!documentPart) throw new Error('DOCX is missing word/document.xml')

  const xml = await documentPart.async('string')
  const instructions = [
    ...Array.from(
      xml.matchAll(/<w:instrText\b[^>]*>([\s\S]*?)<\/w:instrText>/gi),
      (match) => match[1],
    ),
    ...Array.from(
      xml.matchAll(/<w:fldSimple\b[^>]*\bw:instr=(?:"([^"]*)"|'([^']*)')[^>]*>/gi),
      (match) => match[1] ?? match[2] ?? '',
    ),
  ].join(' ')

  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    citationFieldCount: countMatches(instructions, /\bCITATION\b/gi),
    fieldCount:
      countMatches(xml, /<w:fldChar\b[^>]*\bw:fldCharType=(?:"begin"|'begin')[^>]*>/gi) +
      countMatches(xml, /<w:fldSimple\b/gi),
    tableCount: countMatches(xml, /<w:tbl(?=[\s/>])/gi),
    paragraphCount: countMatches(xml, /<w:p(?=[\s/>])/gi),
  }
}

async function runCli() {
  const filePath = process.env.OFFICE_COMPAT_DOCX
  if (!filePath) throw new Error('OFFICE_COMPAT_DOCX is required')
  if (!existsSync(filePath)) throw new Error('OFFICE_COMPAT_DOCX does not exist')
  process.stdout.write(`${JSON.stringify(await inspectWordDocument(filePath), null, 2)}\n`)
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isCli) {
  runCli().catch((error) => {
    const message =
      error instanceof Error &&
      /^OFFICE_COMPAT_DOCX (?:is required|does not exist)$/u.test(error.message)
        ? error.message
        : 'inspection failed'
    process.stderr.write(`word-private-regression: ${message}\n`)
    process.exitCode = 1
  })
}
