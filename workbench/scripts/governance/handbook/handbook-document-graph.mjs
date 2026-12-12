import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const DOCUMENT_MAP_BEGIN = "<!-- BEGIN GENERATED DOCUMENT REFERENCE MAP -->";
export const DOCUMENT_MAP_END = "<!-- END GENERATED DOCUMENT REFERENCE MAP -->";

const ROOT_DOCUMENTS = new Set(["AGENTS.md", "DEVELOPMENT.md", "README.md"]);
const NAVIGATION_DOCUMENTS = new Set([
  "packaging/README.md",
  "runtime/README.md",
  "scripts/README.md",
]);
// Dated design proposals and verification notes are evidence for one past decision, not maintained
// handbook pages. Keeping them out of the graph is what lets the graph stay a statement about the
// documents we still keep true.
const EXCLUDED_PREFIXES = [
  ".superpowers/",
  "docs/500-archive/",
  "docs/design/",
  "docs/generated/",
  "docs/proposals/",
  "docs/superpowers/",
  "docs/third-party/",
  "docs/workstreams/",
];
const ENTRYPOINTS = [
  "README.md",
  "AGENTS.md",
  "DEVELOPMENT.md",
  "docs/README.md",
  ...NAVIGATION_DOCUMENTS,
];

function repositoryFiles(root) {
  return execFileSync(
    "git",
    ["-C", root, "ls-files", "--cached", "-z"],
    { encoding: "utf8", windowsHide: true },
  )
    .split("\0")
    .filter(Boolean)
    .filter((file) => fs.existsSync(path.join(root, file)));
}

export function isMaintainedDocument(file) {
  if (!file.endsWith(".md")) return false;
  if (ROOT_DOCUMENTS.has(file)) return true;
  if (NAVIGATION_DOCUMENTS.has(file)) return true;
  if (!file.startsWith("docs/")) return false;
  return !EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix));
}

export function documentKind(file) {
  if (ROOT_DOCUMENTS.has(file) || file === "docs/README.md") {
    return "entry";
  }
  if (NAVIGATION_DOCUMENTS.has(file)) return "navigation";
  if (file.startsWith("docs/agents/")) return "agent-guidance";
  if (file.startsWith("docs/100-foundations/")) return "foundation";
  if (file.startsWith("docs/200-concepts/")) return "concept";
  if (file.startsWith("docs/300-operations/")) return "operation";
  if (file.startsWith("docs/400-contracts/")) return "contract";
  if (file.startsWith("docs/changelog/")) return "release-evidence";
  return "unknown";
}

function headingText(value) {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_~]/g, "")
    .trim();
}

export function githubHeadingSlug(value) {
  return headingText(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function destinationFrom(raw) {
  const value = raw.trim();
  if (value.startsWith("<")) {
    const end = value.indexOf(">");
    return end < 0 ? value.slice(1) : value.slice(1, end);
  }
  return value.split(/\s+/, 1)[0];
}

export function parseMarkdown(text) {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const anchors = new Set();
  const links = [];
  const references = new Map();
  const referenceUses = [];
  const slugCounts = new Map();
  let fence = null;
  let inComment = false;

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (fence === marker) fence = null;
      else if (fence === null) fence = marker;
      continue;
    }
    if (fence !== null) continue;

    if (line.includes("<!--")) inComment = true;
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }

    for (const match of line.matchAll(/<a\s+[^>]*(?:id|name)=["']([^"']+)["'][^>]*>/gi)) {
      anchors.add(match[1]);
    }

    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const base = githubHeadingSlug(heading[1]);
      const count = slugCounts.get(base) ?? 0;
      slugCounts.set(base, count + 1);
      anchors.add(count === 0 ? base : `${base}-${count}`);
    }

    const definition = line.match(/^\s{0,3}\[([^\]]+)\]:\s*(.+?)\s*$/);
    if (definition) {
      references.set(definition[1].trim().toLowerCase(), {
        destination: destinationFrom(definition[2]),
        line: lineNumber,
      });
      continue;
    }

    const consumedRanges = [];
    for (const match of line.matchAll(/!?\[[^\]]*\]\(([^)\n]+)\)/g)) {
      links.push({ destination: destinationFrom(match[1]), line: lineNumber });
      consumedRanges.push([match.index, match.index + match[0].length]);
    }
    for (const match of line.matchAll(/\[([^\]]+)\]\[([^\]]*)\]/g)) {
      const insideInline = consumedRanges.some(([start, end]) => match.index >= start && match.index < end);
      if (!insideInline) {
        referenceUses.push({ key: (match[2] || match[1]).trim().toLowerCase(), line: lineNumber });
      }
    }
    for (const match of line.matchAll(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>/gi)) {
      links.push({ destination: match[1], line: lineNumber });
    }
  }

  for (const use of referenceUses) {
    const reference = references.get(use.key);
    if (reference) links.push({ destination: reference.destination, line: use.line });
  }
  return { anchors, links };
}

function isExternal(destination) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(destination);
}

function normalizeTarget(root, source, destination) {
  const hash = destination.indexOf("#");
  const beforeHash = hash < 0 ? destination : destination.slice(0, hash);
  const fragment = hash < 0 ? "" : destination.slice(hash + 1);
  const withoutQuery = beforeHash.split("?", 1)[0];
  let decodedPath;
  let decodedFragment;
  try {
    decodedPath = decodeURIComponent(withoutQuery);
    decodedFragment = decodeURIComponent(fragment);
  } catch {
    return { error: "contains invalid percent encoding" };
  }
  const absolute = path.resolve(root, path.dirname(source), decodedPath || path.basename(source));
  const relative = path.relative(root, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return { error: "escapes the repository" };
  }
  return { file: relative.split(path.sep).join("/"), fragment: decodedFragment };
}

export function collectDocumentGraph(root) {
  const files = repositoryFiles(root);
  const documents = files.filter(isMaintainedDocument).sort((a, b) => a.localeCompare(b, "en"));
  const parsed = new Map();
  const errors = [];
  const outbound = new Map(documents.map((file) => [file, new Set()]));
  const inbound = new Map(documents.map((file) => [file, new Set()]));
  const outboundLines = new Map(documents.map((file) => [file, new Map()]));
  const inboundLines = new Map(documents.map((file) => [file, new Map()]));

  for (const file of documents) {
    if (documentKind(file) === "unknown") errors.push(`${file}: unsupported maintained-document path`);
  }

  const parseFile = (file) => {
    if (!parsed.has(file)) parsed.set(file, parseMarkdown(fs.readFileSync(path.join(root, file), "utf8")));
    return parsed.get(file);
  };

  for (const source of documents) {
    for (const link of parseFile(source).links) {
      if (!link.destination || isExternal(link.destination)) continue;
      const target = normalizeTarget(root, source, link.destination);
      if (target.error) {
        errors.push(`${source}:${link.line}: ${link.destination} ${target.error}`);
        continue;
      }
      const targetPath = path.join(root, target.file);
      if (!fs.existsSync(targetPath)) {
        errors.push(`${source}:${link.line}: missing local target ${link.destination}`);
        continue;
      }
      if (target.fragment && fs.statSync(targetPath).isFile() && target.file.endsWith(".md")) {
        if (!parseFile(target.file).anchors.has(target.fragment)) {
          errors.push(`${source}:${link.line}: missing anchor ${link.destination}`);
        }
      }
      if (outbound.has(target.file)) {
        outbound.get(source).add(target.file);
        inbound.get(target.file).add(source);
        const sourceLines = outboundLines.get(source);
        if (!sourceLines.has(target.file)) sourceLines.set(target.file, new Set());
        sourceLines.get(target.file).add(link.line);
        const targetLines = inboundLines.get(target.file);
        if (!targetLines.has(source)) targetLines.set(source, new Set());
        targetLines.get(source).add(link.line);
      }
    }
  }

  const reachable = new Set(ENTRYPOINTS.filter((entry) => outbound.has(entry)));
  const queue = [...reachable];
  while (queue.length) {
    const source = queue.shift();
    for (const target of outbound.get(source)) {
      if (!reachable.has(target)) {
        reachable.add(target);
        queue.push(target);
      }
    }
  }

  return {
    documents: documents.map((file) => ({
      file,
      kind: documentKind(file),
      inbound: [...inbound.get(file)].sort((a, b) => a.localeCompare(b, "en")),
      outbound: [...outbound.get(file)].sort((a, b) => a.localeCompare(b, "en")),
      inboundReferences: [...inboundLines.get(file)]
        .sort(([a], [b]) => a.localeCompare(b, "en"))
        .map(([source, lines]) => `${source}:${[...lines].sort((a, b) => a - b).join(",")}`),
      outboundReferences: [...outboundLines.get(file)]
        .sort(([a], [b]) => a.localeCompare(b, "en"))
        .map(([target, lines]) => `${target}:${[...lines].sort((a, b) => a - b).join(",")}`),
      reachable: reachable.has(file),
    })),
    errors: errors.sort((a, b) => a.localeCompare(b, "en")),
  };
}

function paths(values) {
  return values.length ? values.map((value) => `\`${value}\``).join("<br>") : "-";
}

export function renderDocumentMap(graph) {
  const unreachable = graph.documents.filter((document) => !document.reachable).length;
  const kinds = new Map();
  for (const document of graph.documents) kinds.set(document.kind, (kinds.get(document.kind) ?? 0) + 1);
  const kindSummary = [...kinds]
    .sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([kind, count]) => `\`${kind}\`: **${count}**`)
    .join(", ");
  const lines = [
    DOCUMENT_MAP_BEGIN,
    "_This section is generated by `pnpm handbook:generate`; edit source links, not this table._",
    "",
    `Maintained documents: **${graph.documents.length}**. Not reachable from a handbook entry point: **${unreachable}**.`,
    `Kinds: ${kindSummary}.`,
    "",
    "| Document | Kind | Reachable | Inbound | Outbound | Referenced by | Links to |",
    "| --- | --- | --- | ---: | ---: | --- | --- |",
    ...graph.documents.map((document) =>
      `| \`${document.file}\` | \`${document.kind}\` | ${document.reachable ? "yes" : "no"} | ${document.inbound.length} | ${document.outbound.length} | ${paths(document.inboundReferences ?? document.inbound)} | ${paths(document.outboundReferences ?? document.outbound)} |`,
    ),
    DOCUMENT_MAP_END,
  ];
  return lines.join("\n");
}

export function checkDocumentMap(fileMap, graph) {
  const begin = fileMap.indexOf(DOCUMENT_MAP_BEGIN);
  const end = fileMap.indexOf(DOCUMENT_MAP_END);
  if (begin < 0 || end < begin) return ["Generated document reference map is missing its marked section."];
  const actual = fileMap.slice(begin, end + DOCUMENT_MAP_END.length).replaceAll("\r\n", "\n");
  return actual === renderDocumentMap(graph)
    ? []
    : ["Generated document reference map is stale or different from the current Markdown graph."];
}

function writeDocumentMap(fileMapPath, graph) {
  const rendered = renderDocumentMap(graph);
  const existing = fs.existsSync(fileMapPath)
    ? fs.readFileSync(fileMapPath, "utf8")
    : "# 文档引用图\n\n本文件由 `pnpm handbook:generate` 生成，请修改源文档链接而非表格。\n";
  const begin = existing.indexOf(DOCUMENT_MAP_BEGIN);
  const end = existing.indexOf(DOCUMENT_MAP_END);
  const next = begin >= 0 && end >= begin
    ? `${existing.slice(0, begin)}${rendered}${existing.slice(end + DOCUMENT_MAP_END.length)}`
    : `${existing.trimEnd()}\n\n${rendered}\n`;
  fs.mkdirSync(path.dirname(fileMapPath), { recursive: true });
  fs.writeFileSync(fileMapPath, next.replaceAll("\r\n", "\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const fileMapPath = path.join(root, "docs/generated/document-reference-map.md");
  const graph = collectDocumentGraph(root);
  if (graph.errors.length) {
    for (const error of graph.errors) console.error(error);
    process.exitCode = 1;
  } else if (process.argv.includes("--write")) {
    writeDocumentMap(fileMapPath, graph);
    console.log(`Wrote ${graph.documents.length} document reference entries to docs/generated/document-reference-map.md.`);
  } else {
    const fileMap = fs.existsSync(fileMapPath) ? fs.readFileSync(fileMapPath, "utf8") : "";
    const errors = checkDocumentMap(fileMap, graph);
    if (errors.length) {
      for (const error of errors) console.error(error);
      process.exitCode = 1;
    } else {
      console.log(`Local Markdown links and document reference map are current (${graph.documents.length} documents).`);
    }
  }
}
