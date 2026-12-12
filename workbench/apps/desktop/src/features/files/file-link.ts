// Boundary: neutral parsing of agent-written file references; no host access.

/**
 * The agent references deliverables as ordinary markdown links to absolute local paths
 * (`[报告.docx](D:/work/报告.docx)`), instead of registering them through a tool. This module
 * decides which link targets are local files so the shell can open them in the preview panel
 * rather than handing them to the embedded browser.
 */

/** A trailing `:line` / `:line:column` reference, which is part of the citation, not the path. */
const LINE_SUFFIX = /:(\d+)(?::\d+)?$/;
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;
const UNC_PREFIX = /^\\\\[^\\/]/;
const FILE_SCHEME = /^file:/i;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const BARE_SCHEME = /^(?:mailto|tel|data|javascript|vscode):/i;

/**
 * Resolves a markdown link target to an absolute local file path, or null when the target is
 * not one. POSIX-absolute targets must name a file: a bare `/docs` is far more likely to be a
 * site path than a deliverable, and opening a preview for it would be a dead end.
 */
export function localFilePathFromHref(href: string | undefined): string | null {
  if (!href) return null;
  const value = href.trim();
  if (value.length === 0 || value.length > 4096) return null;
  if (FILE_SCHEME.test(value)) return localPathFromFileUrl(value);

  const raw = decodePath(value);
  if (raw.length === 0 || raw.length > 4096) return null;
  if (URL_SCHEME.test(raw) || BARE_SCHEME.test(raw)) return null;
  const path = raw.replace(LINE_SUFFIX, "");
  if (path.length === 0) return null;
  if (WINDOWS_DRIVE.test(path) || UNC_PREFIX.test(path)) return path;
  if (path.startsWith("/") && hasFileExtension(path)) return path;
  return null;
}

function localPathFromFileUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== "file:" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash
  )
    return null;

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (pathname.includes("\0") || !hasFileExtension(pathname)) return null;

  if (url.hostname && url.hostname.toLowerCase() !== "localhost") {
    return `\\\\${url.hostname}${pathname.replaceAll("/", "\\")}`;
  }
  if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
  if (WINDOWS_DRIVE.test(pathname) || pathname.startsWith("/")) return pathname;
  return null;
}

/**
 * Markdown percent-encodes non-ASCII link targets, so a CJK deliverable name arrives as
 * `%E5%85%89...`. The host stats the literal string, so the path must be decoded back before
 * it leaves the renderer. A malformed sequence is left as-is rather than throwing.
 */
function decodePath(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function hasFileExtension(path: string): boolean {
  const segment = path.split(/[\\/]/).pop() ?? "";
  const dot = segment.lastIndexOf(".");
  return dot > 0 && dot < segment.length - 1;
}

/** Markdown inline links: `[label](target)`, with an optional angle-bracket wrapped target. */
const MARKDOWN_LINK = /\[[^\]]*\]\(\s*(?:<([^>]*)>|([^()\s]+))/g;

/**
 * `[label](<local path>)` where the destination is unwrapped and holds a space. Restricted to
 * Windows drive, UNC, POSIX-absolute, and file URL shapes so a genuinely malformed web link is
 * left alone.
 */
const UNWRAPPED_SPACED_LOCAL_LINK =
  /(\[[^\]\n]*\]\()(?!<)(file:[^)\n]*|[A-Za-z]:[\\/][^)\n]*|\\\\[^)\n]*|\/[^)\n]*)(\))/gi;

type MarkdownCodeSegment = {
  code: boolean;
  text: string;
};

function appendMarkdownSegment(
  segments: MarkdownCodeSegment[],
  code: boolean,
  text: string,
) {
  if (!text) return;
  const previous = segments.at(-1);
  if (previous?.code === code) previous.text += text;
  else segments.push({ code, text });
}

function markdownLines(text: string): string[] {
  const lines = text.match(/[^\n]*(?:\n|$)/g) ?? [];
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function fenceAtLineStart(
  line: string,
): { marker: string; tail: string } | null {
  const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(line);
  if (!match) return null;
  return { marker: match[1], tail: match[2] };
}

function isEscapedBacktick(text: string, index: number): boolean {
  let backslashes = 0;
  for (let at = index - 1; at >= 0 && text[at] === "\\"; at -= 1)
    backslashes += 1;
  return backslashes % 2 === 1;
}

function splitInlineCode(text: string, segments: MarkdownCodeSegment[]) {
  let proseStart = 0;
  let at = 0;
  while (at < text.length) {
    if (text[at] !== "`" || isEscapedBacktick(text, at)) {
      at += 1;
      continue;
    }

    const openerStart = at;
    while (text[at] === "`") at += 1;
    const markerLength = at - openerStart;
    let closerEnd = -1;
    let searchAt = at;
    while (searchAt < text.length) {
      const candidateStart = text.indexOf("`", searchAt);
      if (candidateStart < 0) break;
      let candidateEnd = candidateStart;
      while (text[candidateEnd] === "`") candidateEnd += 1;
      if (candidateEnd - candidateStart === markerLength) {
        closerEnd = candidateEnd;
        break;
      }
      searchAt = candidateEnd;
    }

    appendMarkdownSegment(segments, false, text.slice(proseStart, openerStart));
    if (closerEnd < 0) {
      // Treat an unclosed code span conservatively as code through EOF. This guarantees that a
      // malformed example cannot become a clickable file or a reported deliverable.
      appendMarkdownSegment(segments, true, text.slice(openerStart));
      return;
    }
    appendMarkdownSegment(segments, true, text.slice(openerStart, closerEnd));
    at = closerEnd;
    proseStart = closerEnd;
  }
  appendMarkdownSegment(segments, false, text.slice(proseStart));
}

/**
 * Splits Markdown at one shared CommonMark-style code boundary. Fenced blocks are recognized before
 * inline spans; closing fences must use the opening character, be at least as long, and have only
 * indentation/whitespace around them. Inline backtick runs close only on an equal-length run.
 */
function markdownCodeSegments(text: string): MarkdownCodeSegment[] {
  const blockSegments: MarkdownCodeSegment[] = [];
  let prose = "";
  let fenced = "";
  let fence: { character: string; length: number } | null = null;

  const flushProse = () => {
    appendMarkdownSegment(blockSegments, false, prose);
    prose = "";
  };
  const flushFence = () => {
    appendMarkdownSegment(blockSegments, true, fenced);
    fenced = "";
  };

  for (const line of markdownLines(text)) {
    const candidate = fenceAtLineStart(line);
    if (fence) {
      fenced += line;
      const closes =
        candidate &&
        candidate.marker[0] === fence.character &&
        candidate.marker.length >= fence.length &&
        /^[ \t]*$/.test(candidate.tail);
      if (closes) {
        flushFence();
        fence = null;
      }
      continue;
    }

    if (
      candidate &&
      !(candidate.marker[0] === "`" && candidate.tail.includes("`"))
    ) {
      flushProse();
      fence = {
        character: candidate.marker[0],
        length: candidate.marker.length,
      };
      fenced = line;
      continue;
    }
    prose += line;
  }
  if (fence) flushFence();
  else flushProse();

  const segments: MarkdownCodeSegment[] = [];
  for (const segment of blockSegments) {
    if (segment.code) appendMarkdownSegment(segments, true, segment.text);
    else splitInlineCode(segment.text, segments);
  }
  return segments;
}

function repairLocalFileLinksInProse(text: string): string {
  return text.replace(
    UNWRAPPED_SPACED_LOCAL_LINK,
    (match, open: string, target: string, close: string) =>
      target.includes(" ") && localFilePathFromHref(target)
        ? `${open}<${target}>${close}`
        : match,
  );
}

/**
 * Wraps a spaced local destination in angle brackets so CommonMark accepts it as a link.
 *
 * A destination containing an unescaped space is not a valid inline link, so remark renders the
 * whole `[…](…)` as literal text — no anchor, and no deliverable either. `base_instructions.md`
 * tells the model to wrap such targets itself, but it routinely does not, and on macOS the default
 * workspace lives under `~/Library/Application Support/…`, so EVERY path carries a space. Repairing
 * the destination here is deterministic; relying on the model to remember is not.
 *
 * Known limit: a path containing `)` still cannot be recovered, because nothing distinguishes that
 * byte from the link's own terminator.
 */
export function repairLocalFileLinks(text: string): string {
  if (!text.includes("](")) return text;
  return markdownCodeSegments(text)
    .map((segment) =>
      segment.code ? segment.text : repairLocalFileLinksInProse(segment.text),
    )
    .join("");
}

/**
 * Collects the local files an assistant message points at. This is the deliverable list:
 * `base_instructions.md` tells the model to write every finished file as a markdown link to its
 * absolute path, and to leave scratch files, intermediate outputs and files it merely read
 * unlinked. Nothing here infers anything from file type or directory shape.
 */
export function localFilePathsInMarkdown(text: string): string[] {
  const paths: string[] = [];
  for (const segment of markdownCodeSegments(text)) {
    if (segment.code) continue;
    for (const match of repairLocalFileLinksInProse(segment.text).matchAll(
      MARKDOWN_LINK,
    )) {
      const path = localFilePathFromHref(match[1] ?? match[2]);
      if (path) paths.push(path);
    }
  }
  return paths;
}

/** Comparable form of a path: forward slashes, lowercase, no trailing separator. */
export function normalizePathForMatch(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Shorten path-shaped labels only; author-written descriptions remain meaningful. */
export function localFileLinkLabel(label: string, href: string): string {
  const labelPath = localFilePathFromHref(label);
  const destination = localFilePathFromHref(href);
  if (!labelPath || !destination || labelPath !== destination) return label;
  const name = destination.split(/[\\/]/).pop() ?? label;
  const location =
    label.match(LINE_SUFFIX)?.[0] ?? href.match(LINE_SUFFIX)?.[0] ?? "";
  return `${name}${location}`;
}

interface FileReferenceNode {
  type: string;
  value?: string;
  url?: string;
  children?: FileReferenceNode[];
}

/** Inline path references use the same preview action as links. Never rewrite code blocks. */
export function remarkInlineFileReferences() {
  return (tree: unknown) => {
    const visit = (parent: FileReferenceNode) => {
      if (
        parent.type === "link" ||
        parent.type === "linkReference" ||
        parent.type === "code"
      )
        return;
      for (const [index, child] of (parent.children ?? []).entries()) {
        if (
          child.type === "inlineCode" &&
          child.value &&
          /\.[a-zA-Z0-9]{1,16}(?::\d+(?::\d+)?)?$/.test(child.value) &&
          localFilePathFromHref(child.value)
        ) {
          parent.children![index] = {
            type: "link",
            url: child.value,
            children: [{ type: "text", value: child.value }],
          };
        } else visit(child);
      }
    };
    visit(tree as FileReferenceNode);
  };
}
