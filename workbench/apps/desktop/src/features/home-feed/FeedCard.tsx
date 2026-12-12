import { useConversationCard } from "../card-conversation/CardConversationContext";
import { feedCardContext, sourceCardContext } from "./card-context";
import { BookOpen, BookOpenCheck, BookX, Bookmark, Flame, Layers3, Sparkles } from "lucide-react";
import { useState } from "react";
import { safeSourceUrl, timeLabel, coverColor, type FeedEvent, type FeedSource } from "./feed-model";
import { CwSpinner } from "../../ui/components/feedback/Loading";

import { SourceImage } from "./SourceImage";

export function FeedCard({ event, featured, variant, saved, saving, canSave = true, readlisted = false, readlistFailed = false, readlistPending = false, onReadlist, onOpen, onSave, onOpenSource }: {
  event: FeedEvent; featured: boolean; variant?: "lead" | "mini" | "card"; saved: boolean; saving: boolean; canSave?: boolean;
  readlisted?: boolean; readlistFailed?: boolean; readlistPending?: boolean; onReadlist?(): void;
  onOpenSource?(source: FeedSource): void;
  onOpen(): void; onSave(): void;
}) {
  const cardProps = useConversationCard();
  const layout = variant ?? (featured ? "lead" : "card");
  const size = layout === "lead" ? "large" : "small";
  const [paused, setPaused] = useState(false);
  return <article {...cardProps(() => feedCardContext(event))} data-feed-event-id={event.id} className={`home-event is-${size} home-story-${layout}`} onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)} onFocusCapture={() => setPaused(true)} onBlurCapture={e => { if (!e.currentTarget.contains(e.relatedTarget)) setPaused(false); }}>
    <div className="home-event-cover">
      <SourceImage event={event} eager={layout === "lead"} paused={paused || layout === "mini"} compact={layout === "mini"} />
      <button className="home-cover-open" onClick={onOpen} aria-label={`阅读：${event.title}`} type="button">
      <span className="home-event-cover-shade" />
    </button></div>
    <div className="home-event-body">
      <div className="home-story-kicker"><span className="home-story-category"><i style={{ backgroundColor: coverColor(event.category) }} />{event.category}</span>{event.heat !== null && layout !== "mini" ? <span className="home-story-heat" title="根据报道数量、来源多样性与时效计算的事件热度"><Flame size={11} />{Math.round(event.heat)}</span> : null}</div>
      <h3><button onClick={onOpen} type="button">{event.title}</button></h3>
      {(event.analysis?.summary ?? event.summary) ? <p className="home-event-summary">
        <span><Sparkles size={12} />{event.analysis !== null ? "AI 总结" : "原文摘要"}</span>
        {event.analysis?.summary ?? event.summary}
      </p> : <p className="home-event-pending">打开详情，查看来源并继续研究</p>}
      {size === "large" && event.analysis?.implications[0] ? <p className="home-event-insight"><span>AI 解读</span>{event.analysis.implications[0].text}</p> : null}
      <div className="home-event-meta"><button className="home-text-button" onClick={onOpen} type="button"><Layers3 size={13} />
        {event.sources.length > 1 ? `${event.sources.length} 篇报道` : event.sources[0].sourceName}
      </button><span>{timeLabel(Math.max(...event.sources.map(s => s.publishedAt)))}</span>
      {onReadlist && <button className="home-icon-button" aria-label={`${readlistPending ? "正在加入 Readlist" : readlistFailed ? "Readlist 加入失败" : readlisted ? "已加入 Readlist" : "加入 Readlist"}：${event.title}`} aria-busy={readlistPending} disabled={readlistPending || readlisted} onClick={onReadlist} type="button">{readlistPending ? <CwSpinner size={15} /> : readlistFailed ? <BookX size={15} /> : readlisted ? <BookOpenCheck size={15} /> : <BookOpen size={15} />}</button>}
      <button className="home-icon-button" aria-label={`${saving ? (saved ? "正在取消收藏" : "正在收藏") : saved ? "取消收藏" : "收藏"}：${event.title}`} aria-pressed={saved} aria-busy={saving} disabled={saving || !canSave} onClick={onSave} type="button">{saving ? <CwSpinner size={15} /> : <Bookmark size={15} fill={saved ? "currentColor" : "none"} />}</button></div>
      {event.sources.length > 1 ? <details className="home-cluster-disclosure"><summary>展开相关报道 <span>+{event.sources.length - 1}</span></summary><ul>{event.sources.map(source => <li {...cardProps(() => sourceCardContext(source))} key={`${source.kind}:${source.id}`}><span>{source.sourceName}</span><a href={safeSourceUrl(source.url) ?? undefined} target={onOpenSource ? undefined : "_blank"} rel="noreferrer noopener" onClick={e => { if (onOpenSource) { e.preventDefault(); onOpenSource(source); } }}>{source.title}</a></li>)}</ul></details> : null}
    </div>
  </article>;
}
