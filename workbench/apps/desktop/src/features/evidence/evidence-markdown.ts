// Presentation only: never repairs identities, hashes or source coordinates.
import { parseEvidenceHref } from "./evidence-reference";

export const UNAVAILABLE_EVIDENCE_HREF = "cata-evidence-unavailable:invalid";
export const PENDING_EVIDENCE_HREF = "cata-evidence-unavailable:pending";

/** Hide reserved payloads before Markdown can expose malformed destinations as prose.
 * Scan each candidate once; never repeatedly decode or try to infer a reference.
 * Ordinary fenced code stays untouched. The code renderer owns reserved fences.
 */
export function presentEvidenceMarkdown(
  text: string,
  pending: boolean,
): string {
  if (!/cata-evidence(?::|%3a)/i.test(text)) return text;
  const chunks: string[] = [];
  const lines = /.*(?:\n|$)/g;
  let fenced: { char: string; length: number } | null = null;
  let proseStart = 0;
  let match: RegExpExecArray | null;
  while ((match = lines.exec(text)) && match[0]) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(match[0]);
    if (!fence) continue;
    if (!fenced) {
      chunks.push(presentProse(text.slice(proseStart, match.index), pending));
      proseStart = match.index;
      fenced = { char: fence[1][0], length: fence[1].length };
    } else if (
      fence[1][0] === fenced.char &&
      fence[1].length >= fenced.length &&
      !fence[2].trim()
    ) {
      chunks.push(text.slice(proseStart, lines.lastIndex));
      proseStart = lines.lastIndex;
      fenced = null;
    }
  }
  chunks.push(
    fenced
      ? text.slice(proseStart)
      : presentProse(text.slice(proseStart), pending),
  );
  return chunks.join("");
}

function presentProse(text: string, pending: boolean): string {
  const marker = /cata-evidence(?::|%3a)/gi;
  const chunks: string[] = [];
  let copied = 0;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(text))) {
    const start = match.index;
    const prefixStart = Math.max(copied, start - 512);
    const prefix = text.slice(prefixStart, start);
    if (/https?:\/\/[^\s<>]*$/i.test(prefix)) continue;
    const link = /\[([^\[\]\n]{0,400})\]\(\s*<?\s*$/.exec(prefix);
    const angle = /<\s*$/.test(prefix);
    const payloadStart = marker.lastIndex;
    let end = payloadStart;
    // Raw JSON is invalid as a URL, but still must not leak through its spaces.
    if (text[end] === "{") {
      let depth = 0;
      let quoted = false;
      let escaped = false;
      for (; end < text.length; end++) {
        const char = text[end];
        if (char === "\n" && text[end + 1] === "\n") break;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (quoted && char === "\\") {
          escaped = true;
          continue;
        }
        if (char === '"') quoted = !quoted;
        if (quoted) continue;
        if (char === "{") depth++;
        if (char === "}" && --depth === 0) {
          end++;
          break;
        }
      }
    } else {
      let parentheses = 0;
      for (; end < text.length; end++) {
        const char = text[end];
        if (/\s/.test(char)) {
          let next = end;
          while (text[next] === " " || text[next] === "\t") next++;
          if (text[next] === "\r") next++;
          if (text[next] === "\n") next++;
          while (text[next] === " " || text[next] === "\t") next++;
          // A wrapped encoded payload is still invalid, but its continuation
          // belongs to the same hidden reference rather than the next prose.
          if (
            text[next] === "%" &&
            /^[a-f0-9]{2}$/i.test(text.slice(next + 1, next + 3))
          ) {
            end = next - 1;
            continue;
          }
        }
        if (/\s|[<>\]`]/.test(char)) break;
        if (!angle && char === ")" && parentheses === 0) break;
        if (char === "(") parentheses++;
        if (char === ")") parentheses--;
      }
    }
    const href = text.slice(start, end);
    let consumed = end;
    let closer = end;
    while (text[closer] === " " || text[closer] === "\t") closer++;
    if ((angle && text[closer] === ">") || (link && text[closer] === ")"))
      consumed = closer;
    const hasTrailingSpace = consumed !== end;
    if (angle && text[consumed] === ">") consumed++;
    const closed = link && text[consumed] === ")";
    if (closed) consumed++;
    if (link && closed && !hasTrailingSpace && parseEvidenceHref(href)) {
      // Valid references are byte-for-byte unchanged for completed capture.
      chunks.push(text.slice(copied, consumed));
    } else {
      const replaceFrom = link
        ? prefixStart + link.index
        : angle
          ? start - 1
          : start;
      chunks.push(text.slice(copied, replaceFrom));
      const label = link?.[1] || "来源";
      const fallback = pending
        ? PENDING_EVIDENCE_HREF
        : UNAVAILABLE_EVIDENCE_HREF;
      chunks.push(`[${label}](<${fallback}>)`);
    }
    copied = consumed;
    marker.lastIndex = Math.max(consumed, marker.lastIndex);
  }
  chunks.push(text.slice(copied));
  return chunks.join("");
}
