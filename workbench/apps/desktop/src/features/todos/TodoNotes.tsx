import { ChevronDown, ExternalLink, Layers3 } from "lucide-react";

// Homepage-created todos already store one “source: URL” per line. Project those
// references without rewriting the user's notes or requiring a data migration.
export function TodoNotes({ notes }: { notes: string }) {
  const sources: { name: string; url: string; host: string }[] = [];
  const text: string[] = [];
  for (const line of notes.split(/\r?\n/)) {
    const match = line.trim().match(/^(.{1,160}?)[：:]\s*(https?:\/\/\S+)$/i);
    if (match) {
      try {
        const url = new URL(match[2]);
        if (url.hostname && !url.username && !url.password) {
          sources.push({ name: match[1].trim(), url: url.href, host: url.hostname });
          continue;
        }
      } catch { /* Keep malformed references as ordinary, editable notes. */ }
    }
    text.push(line);
  }
  const prose = text.join("\n").trim();
  const names = [...new Set(sources.map(source => source.name))];
  return <>
    {prose ? <small className="todo-notes-preview">{prose}</small> : null}
    {sources.length ? <details className="todo-source-references">
      <summary>
        <span className="todo-source-badge"><Layers3 aria-hidden="true" size={13} />关联报道 · {sources.length} 篇</span>
        <span className="todo-source-names">{names.slice(0, 3).join(" · ")}{names.length > 3 ? ` 等 ${names.length} 个来源` : ""}</span>
        <ChevronDown className="todo-source-chevron" aria-hidden="true" size={13} />
      </summary>
      <ul>{sources.map((source, index) => <li key={`${source.url}:${index}`}>
        <a href={source.url} target="_blank" rel="noopener noreferrer">
          <span>{source.name}{" "}<small>{source.host}</small></span>
          <ExternalLink aria-hidden="true" size={13} />
        </a>
      </li>)}</ul>
    </details> : null}
  </>;
}
