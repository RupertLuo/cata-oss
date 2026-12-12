import { useState } from "react";
import { Sparkles } from "lucide-react";
import type { FeedEvent, FeedSource } from "./feed-model";

/** Explicit user action: use the account-billed conversation, never the shared feed worker. */
export function FeedReading({ event, onRead, busy, unavailable }: {
  event: FeedEvent; onRead(source: FeedSource): void; busy: boolean; unavailable?: string;
}) {
  const [sourceKey, setSourceKey] = useState(`${event.sources[0].kind}:${event.sources[0].id}`);
  const source = event.sources.find(s => `${s.kind}:${s.id}` === sourceKey) ?? event.sources[0];
  return <div className="home-reading" role="group" aria-label="原文速读">
    {event.sources.length > 1 && <select aria-label="选择速读报道" value={sourceKey} onChange={e => setSourceKey(e.target.value)} disabled={busy}>
      {event.sources.map(s => <option key={`${s.kind}:${s.id}`} value={`${s.kind}:${s.id}`}>{s.sourceName} · {s.title}</option>)}
    </select>}
    <button type="button" className="home-button" disabled={busy || Boolean(unavailable)} title={unavailable || "使用你的积分，在对话中生成原文速读"} onClick={() => onRead(source)}><Sparkles size={14} />生成速读</button>
  </div>;
}
