// Boundary: Deterministic local OOXML inspection for investment-agreement-review; extracts source coverage evidence but makes no legal or commercial judgment.
// Safety: archive expansion is bounded before any text artifact is emitted.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

const MAX_ENTRIES = 10_000;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const WORD_TEXT_PART = /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml$/u;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function decodeXml(text) {
  return text
    .replace(/&#x([0-9a-f]+);/giu, (_, value) => String.fromCodePoint(Number.parseInt(value, 16)))
    .replace(/&#([0-9]+);/gu, (_, value) => String.fromCodePoint(Number.parseInt(value, 10)))
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

function attr(attributes, name) {
  const match = attributes.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "u"));
  return match ? decodeXml(match[1]) : null;
}

function xmlTag(xml, name) {
  const match = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "u"));
  return match ? decodeXml(match[1].replace(/<[^>]+>/gu, "")).trim() : null;
}

function textFromFragment(fragment, { includeDeleted = false } = {}) {
  let source = fragment;
  if (!includeDeleted) {
    source = source
      .replace(/<w:del\b[\s\S]*?<\/w:del>/gu, "")
      .replace(/<w:moveFrom\b[\s\S]*?<\/w:moveFrom>/gu, "");
  }
  const output = [];
  const token = /<w:(t|delText)\b[^>]*>([\s\S]*?)<\/w:\1>|<w:(tab|br|cr)\b[^>]*\/?\s*>/gu;
  for (const match of source.matchAll(token)) {
    if (match[1]) output.push(decodeXml(match[2].replace(/<[^>]+>/gu, "")));
    else if (match[3] === "tab") output.push("\t");
    else output.push("\n");
  }
  return output.join("").replace(/[ \t]+\n/gu, "\n").trim();
}

function locateEndOfCentralDirectory(buffer) {
  const minimum = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new Error("DOCX ZIP end-of-central-directory record is missing");
}

export function readZipEntries(buffer) {
  const eocd = locateEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount > MAX_ENTRIES) throw new Error(`DOCX has too many ZIP entries: ${entryCount}`);
  const entries = new Map();
  let cursor = centralOffset;
  let totalBytes = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central-directory entry at index ${index}`);
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    cursor += 46 + nameLength + extraLength + commentLength;
    if (flags & 0x1) throw new Error(`Encrypted DOCX entry is not supported: ${name}`);
    if (uncompressedSize > MAX_ENTRY_BYTES) throw new Error(`DOCX entry is too large: ${name}`);
    totalBytes += uncompressedSize;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error("DOCX expands beyond the inspection safety limit");
    if (name.endsWith("/")) continue;
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header: ${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    let contents;
    if (method === 0) contents = Buffer.from(compressed);
    else if (method === 8) contents = inflateRawSync(compressed);
    else throw new Error(`Unsupported DOCX compression method ${method}: ${name}`);
    if (contents.length !== uncompressedSize) {
      throw new Error(`DOCX entry length mismatch: ${name}`);
    }
    entries.set(name, contents);
  }
  return entries;
}

function paragraphRecords(part, xml) {
  const records = [];
  let index = 0;
  for (const match of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gu)) {
    index += 1;
    const fragment = match[0];
    const text = textFromFragment(fragment);
    const commentIds = [...fragment.matchAll(/<w:comment(?:RangeStart|RangeEnd|Reference)\b[^>]*w:id="([^"]+)"/gu)]
      .map((item) => item[1]);
    records.push({
      part,
      locator: `${part}#p${index}`,
      text,
      comment_ids: [...new Set(commentIds)],
      highlighted: /<w:highlight\b/gu.test(fragment),
    });
  }
  return records;
}

function tableCellRecords(part, xml) {
  const records = [];
  let tableIndex = 0;
  for (const table of xml.matchAll(/<w:tbl\b[\s\S]*?<\/w:tbl>/gu)) {
    tableIndex += 1;
    let rowIndex = 0;
    for (const row of table[0].matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/gu)) {
      rowIndex += 1;
      let cellIndex = 0;
      for (const cell of row[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/gu)) {
        cellIndex += 1;
        const text = textFromFragment(cell[0]);
        records.push({
          locator: `${part}#tbl${tableIndex}/tr${rowIndex}/tc${cellIndex}`,
          channel: "table_cell",
          text,
          empty: text.length === 0,
        });
      }
    }
  }
  return records;
}

function commentRecords(xml, paragraphs) {
  const anchors = new Map();
  for (const paragraph of paragraphs) {
    for (const id of paragraph.comment_ids) {
      const values = anchors.get(id) ?? [];
      values.push({ locator: paragraph.locator, snippet: paragraph.text.slice(0, 240) });
      anchors.set(id, values);
    }
  }
  const comments = [];
  for (const match of xml.matchAll(/<w:comment\b([^>]*)>([\s\S]*?)<\/w:comment>/gu)) {
    const attributes = match[1];
    comments.push({
      id: attr(attributes, "w:id") ?? String(comments.length),
      author: attr(attributes, "w:author"),
      date: attr(attributes, "w:date"),
      text: textFromFragment(match[2], { includeDeleted: true }),
      anchors: anchors.get(attr(attributes, "w:id")) ?? [],
    });
  }
  return comments;
}

function revisionRecords(part, xml) {
  const revisions = [];
  let paragraphIndex = 0;
  for (const paragraph of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gu)) {
    paragraphIndex += 1;
    for (const match of paragraph[0].matchAll(/<w:(ins|del|moveFrom|moveTo)\b([^>]*)>([\s\S]*?)<\/w:\1>/gu)) {
      const attributes = match[2];
      revisions.push({
        id: `${part}:${match[1]}:${attr(attributes, "w:id") ?? revisions.length}`,
        type: match[1],
        author: attr(attributes, "w:author"),
        date: attr(attributes, "w:date"),
        text: textFromFragment(match[3], { includeDeleted: true }).slice(0, 500),
        part,
        locator: `${part}#p${paragraphIndex}`,
      });
    }
  }
  return revisions;
}

function placeholderRecords(paragraphs) {
  const placeholders = [];
  const pattern = /【[^】\r\n]{0,120}】|\[\[[^\]\r\n]{1,120}\]\]|<TODO>|\b(?:TODO|TBD|XXXX+)\b/giu;
  for (const paragraph of paragraphs) {
    for (const match of paragraph.text.matchAll(pattern)) {
      placeholders.push({
        id: `placeholder-${String(placeholders.length + 1).padStart(4, "0")}`,
        locator: paragraph.locator,
        token: match[0],
        snippet: paragraph.text.slice(Math.max(0, match.index - 70), (match.index ?? 0) + match[0].length + 70),
      });
    }
  }
  return placeholders;
}

function clauseAndReferenceRecords(paragraphs) {
  const labels = new Set();
  for (const paragraph of paragraphs) {
    const match = paragraph.text.match(/^\s*(\d+(?:\.\d+){0,5})(?=\s|[^\d.]|$)/u);
    if (match) labels.add(match[1]);
  }
  const references = [];
  const patterns = [
    /(?:本协议)?第\s*(\d+(?:\.\d+)+)\s*(?:条|款|项)/gu,
    /本协议(?:第)?\s*(\d+(?:\.\d+)+)\s*(?:条|款|项)/gu,
    /(?<![\d.])(\d+(?:\.\d+){1,5})\s*条/gu,
  ];
  const seen = new Set();
  for (const paragraph of paragraphs) {
    for (const pattern of patterns) {
      for (const match of paragraph.text.matchAll(pattern)) {
        const key = `${paragraph.locator}:${match[1]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        references.push({
          id: `crossref-${String(references.length + 1).padStart(4, "0")}`,
          target: match[1],
          locator: paragraph.locator,
          snippet: paragraph.text.slice(Math.max(0, match.index - 60), (match.index ?? 0) + match[0].length + 60),
          status: labels.has(match[1]) ? "resolved" : "missing_candidate",
        });
      }
    }
  }
  return { clause_labels: [...labels].sort(), cross_references: references };
}

function countMatches(xml, pattern) {
  return [...xml.matchAll(pattern)].length;
}

export async function inspectDocx(filePath, { sourceId = "source-001" } = {}) {
  const absolute = path.resolve(filePath);
  const bytes = await readFile(absolute);
  const entries = readZipEntries(bytes);
  if (!entries.has("[Content_Types].xml") || !entries.has("word/document.xml")) {
    throw new Error(`File is not a WordprocessingML DOCX: ${absolute}`);
  }
  const textParts = [...entries.keys()].filter((name) => WORD_TEXT_PART.test(name)).sort();
  const paragraphs = [];
  const revisions = [];
  const partStats = [];
  let tables = 0;
  let rows = 0;
  let cells = 0;
  let highlights = 0;
  let sections = 0;
  let emptyTables = 0;
  const deletedText = [];
  for (const part of textParts) {
    const xml = entries.get(part).toString("utf8");
    const partParagraphs = paragraphRecords(part, xml);
    paragraphs.push(...partParagraphs);
    revisions.push(...revisionRecords(part, xml));
    tables += countMatches(xml, /<w:tbl\b/gu);
    rows += countMatches(xml, /<w:tr\b/gu);
    cells += countMatches(xml, /<w:tc\b/gu);
    highlights += countMatches(xml, /<w:highlight\b/gu);
    sections += countMatches(xml, /<w:sectPr\b/gu);
    for (const table of xml.matchAll(/<w:tbl\b[\s\S]*?<\/w:tbl>/gu)) {
      if (!textFromFragment(table[0], { includeDeleted: true })) emptyTables += 1;
    }
    for (const deletion of xml.matchAll(/<w:(?:del|moveFrom)\b[\s\S]*?<\/w:(?:del|moveFrom)>/gu)) {
      const value = textFromFragment(deletion[0], { includeDeleted: true });
      if (value) deletedText.push(value);
    }
    partStats.push({
      part,
      sha256: sha256(entries.get(part)),
      paragraphs: partParagraphs.length,
      visible_characters: partParagraphs.reduce((sum, item) => sum + item.text.length, 0),
    });
  }
  const commentsXml = entries.get("word/comments.xml")?.toString("utf8") ?? "";
  const comments = commentRecords(commentsXml, paragraphs);
  const placeholders = placeholderRecords(paragraphs);
  const referenceData = clauseAndReferenceRecords(paragraphs.filter((item) => item.part === "word/document.xml"));
  const visibleText = paragraphs.map((item) => item.text).filter(Boolean).join("\n");
  const locatedRecords = [
    ...paragraphs.filter((item) => item.text).map((item) => ({
      locator: item.locator,
      channel: "visible_text",
      text: item.text,
    })),
    ...revisions.filter((item) => item.text).map((item) => ({
      locator: item.locator,
      channel: ["del", "moveFrom"].includes(item.type) ? "deleted_text" : "visible_text",
      text: item.text,
      record_id: item.id,
    })),
    ...comments.filter((item) => item.text).map((item) => ({
      locator: `word/comments.xml#comment[${item.id}]`,
      channel: "comments_text",
      text: item.text,
      record_id: item.id,
    })),
    ...textParts.flatMap((part) => tableCellRecords(part, entries.get(part).toString("utf8"))),
  ];
  const core = entries.get("docProps/core.xml")?.toString("utf8") ?? "";
  const app = entries.get("docProps/app.xml")?.toString("utf8") ?? "";
  const media = [...entries.keys()].filter((name) => /^word\/(?:media|embeddings)\//u.test(name));
  const externalRelationships = [...entries.entries()]
    .filter(([name]) => name.endsWith(".rels"))
    .reduce((sum, [, value]) => sum + countMatches(value.toString("utf8"), /TargetMode="External"/gu), 0);
  const record = {
    source_id: sourceId,
    path: absolute,
    sha256: sha256(bytes),
    bytes: bytes.length,
    metadata: {
      title: xmlTag(core, "dc:title"),
      creator: xmlTag(core, "dc:creator"),
      last_modified_by: xmlTag(core, "cp:lastModifiedBy"),
      created: xmlTag(core, "dcterms:created"),
      modified: xmlTag(core, "dcterms:modified"),
      declared_pages: Number.parseInt(xmlTag(app, "Pages") ?? "", 10) || null,
    },
    coverage: {
      archive_entries: entries.size,
      text_parts: textParts,
      headers: textParts.filter((name) => /^word\/header/u.test(name)).length,
      footers: textParts.filter((name) => /^word\/footer/u.test(name)).length,
      footnotes_present: entries.has("word/footnotes.xml"),
      endnotes_present: entries.has("word/endnotes.xml"),
      paragraphs: paragraphs.length,
      tables,
      rows,
      cells,
      sections,
      comments: comments.length,
      tracked_insertions: revisions.filter((item) => item.type === "ins" || item.type === "moveTo").length,
      tracked_deletions: revisions.filter((item) => item.type === "del" || item.type === "moveFrom").length,
      highlights,
      placeholders: placeholders.length,
      empty_tables: emptyTables,
      embedded_objects: media.length,
      external_relationships: externalRelationships,
      signature_markers: (visibleText.match(/以下无正文|签署页|签字|盖章/gu) ?? []).length,
      visible_characters: visibleText.length,
    },
    parts: partStats,
    comments,
    revisions,
    placeholders,
    ...referenceData,
  };
  return {
    record,
    visible_text: visibleText,
    deleted_text: deletedText.join("\n"),
    comments_text: comments.map((item) => `[${item.id}] ${item.author ?? ""}: ${item.text}`).join("\n"),
    located_records: locatedRecords,
  };
}

export function hashBytes(value) {
  return sha256(value);
}
