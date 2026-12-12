// Boundary: shared Composer quote policy; serializes user-visible context into a Turn prompt.

export function composePromptWithQuotes(prompt: string, quotes: string[]): string {
  const normalizedPrompt = prompt.trim();
  const normalizedQuotes = quotes.map((quote) => quote.trim()).filter(Boolean);
  if (normalizedQuotes.length === 0) return normalizedPrompt;

  const quoted = normalizedQuotes.map((quote, index) => {
    const label = normalizedQuotes.length > 1 ? `引用 ${index + 1}` : "引用内容";
    return `${label}：\n${quote.split("\n").map((line) => `> ${line}`).join("\n")}`;
  }).join("\n\n");
  return normalizedPrompt ? `${quoted}\n\n${normalizedPrompt}` : quoted;
}

export interface QuotedPrompt {
  prompt: string;
  quotes: string[];
}

export function parsePromptWithQuotes(value: string): QuotedPrompt {
  const normalized = value.trim();
  const lines = normalized.split("\n");
  const quotes: string[] = [];
  let cursor = 0;

  while (/^引用(?:内容| \d+)：$/.test(lines[cursor] ?? "")) {
    cursor += 1;
    const quoteLines: string[] = [];
    while ((lines[cursor] ?? "").startsWith(">")) {
      quoteLines.push((lines[cursor] ?? "").replace(/^> ?/, ""));
      cursor += 1;
    }
    const quote = quoteLines.join("\n").trim();
    if (!quote) return { prompt: normalized, quotes: [] };
    quotes.push(quote);
    while (lines[cursor] === "") cursor += 1;
  }

  if (quotes.length === 0) return { prompt: normalized, quotes: [] };
  return { prompt: lines.slice(cursor).join("\n").trim(), quotes };
}

export function mergeComposerQuotes(left: string[], right: string[]): string[] {
  const merged: string[] = [];
  for (const quote of [...left, ...right]) {
    const normalized = quote.trim();
    if (normalized && !merged.includes(normalized)) merged.push(normalized);
  }
  return merged.slice(0, 8);
}
