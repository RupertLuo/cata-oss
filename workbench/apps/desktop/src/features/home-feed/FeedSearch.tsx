import { Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FeedEvent, FeedSearchResource } from "../../local-backend/selected-channel/home/feed";

export function FeedSearch({owner, search, onResults, initialQuery = "", autoFocus = false, onClose}: {autoFocus?: boolean; onClose?(): void; owner: string; initialQuery?: string; search?: (query: string) => Promise<FeedSearchResource>; onResults(events: FeedEvent[] | null, query: string): void}) {
  const [query, setQuery] = useState(initialQuery);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const generation = useRef(0);
  useEffect(() => { generation.current++; return () => { generation.current++; }; }, [owner]);
  if (!search) return null;
  const clear = () => { generation.current++; setQuery(""); setStatus(""); setBusy(false); onResults(null, ""); };
  return <form className="home-feed-search" role="search" onKeyDown={e => { if (e.key === "Escape" && onClose) { e.preventDefault(); clear(); onClose(); } }} onSubmit={async e => {
    e.preventDefault(); if (!query.trim() || busy) return;
    const request = ++generation.current; setBusy(true); setStatus("");
    try {
      const result = await search(query.trim());
      if (request !== generation.current) return;
      onResults(result.events, query.trim());
      setStatus(`${result.events.length} 个结果 · ${result.semantic ? "语义与关键词匹配" : "关键词匹配，语义搜索暂不可用"}`);
    } catch { if (request === generation.current) setStatus("搜索暂不可用，请重试"); }
    finally { if (request === generation.current) setBusy(false); }
  }}>
    <Search size={16}/><input autoFocus={autoFocus} aria-label="搜索事件、报道与收藏" placeholder="搜索事件、报道与收藏" maxLength={200} disabled={busy} value={query} onChange={e=>setQuery(e.target.value)}/>
    <button type="submit" className="home-text-button" disabled={busy || !query.trim()}>{busy ? "搜索中…" : "搜索"}</button>
    {onClose ? <button type="button" className="home-icon-button" aria-label="关闭搜索" title="关闭搜索（Esc）" onClick={() => { clear(); onClose(); }}><X size={15}/></button> : query && <button type="button" className="home-icon-button" aria-label="清除搜索" onClick={clear}><X size={15}/></button>}
    <span role="status">{status}</span>
  </form>;
}
