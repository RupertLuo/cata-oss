import { useEffect, useRef, type ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, BookOpen, BookOpenCheck, BookX, Bookmark, Check, Layers3, Plus, Sparkles } from "lucide-react";
import { useConversationCard } from "../card-conversation/CardConversationContext";
import { feedCardContext, sourceCardContext } from "./card-context";
import { FeedReading } from "./FeedReading";
import type { SourcedStatement } from "../../local-backend/selected-channel/home/feed-analysis";
import { safeSourceUrl, timeLabel, type FeedEvent, type FeedSource } from "./feed-model";
import { SourceImage } from "./SourceImage";
import { CwSpinner } from "../../ui/components/feedback/Loading";

export function FeedDetail({ event, saved, saving = false, readlisted = false, readlistFailed = false, readlistPending = false, onReadlist, busy, canSave = true, savedView = false, onBack, onSave, onTodo, onResearch, onRead, onOpenSource, preferences, aiUnavailable, researchBusy = false }: {
  event: FeedEvent; saved: boolean; saving?: boolean; busy: boolean; canSave?: boolean; savedView?: boolean;
  readlisted?: boolean; readlistFailed?: boolean; readlistPending?: boolean; onReadlist?(): void;
  onOpenSource?(source: FeedSource): void;
  onRead?(source: FeedSource): void;
  preferences?: ReactNode;
  aiUnavailable?: string;
  researchBusy?: boolean;
  onBack(): void; onSave(): void; onTodo(): void; onResearch(): void;
}) {
  const cardProps = useConversationCard();
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => { back.current?.focus({ preventScroll: true }); }, [event.id]);
  const analysis = event.analysis;
  const summary = analysis?.summary || event.summary || event.sources.find(s => s.summary?.trim())?.summary;
  const references = (statement: SourcedStatement) => <span className="home-evidence">{statement.sourceIds.map(id => {
    const index = event.sources.findIndex(source => `${source.kind}:${source.id}` === id);
    return index < 0 ? null : <a href={`#home-source-${index}`} key={id} aria-label={`来源 ${index + 1}：${event.sources[index].sourceName}`}>[{index + 1}]</a>;
  })}</span>;
  return <section className="home-detail" aria-label="事件详情" onKeyDown={e => { if (e.key === "Escape" && !e.defaultPrevented) onBack(); }}>
    <div className="home-detail-toolbar">
      <button ref={back} className="home-text-button" onClick={onBack} type="button"><ArrowLeft size={16} />{savedView ? "返回收藏集合" : "返回推荐"}</button>
      <div className="home-detail-actions">
        {preferences}
        <button className="home-button" disabled={busy || saving || !canSave} onClick={onSave} type="button" aria-pressed={saved} aria-busy={saving}>{saving ? <CwSpinner size={15} /> : saved ? <Check size={15} /> : <Bookmark size={15} />}{saving ? (saved ? "正在取消收藏…" : "正在收藏…") : saved ? "已收藏" : event.sources.length > 1 ? "收藏集合" : "收藏"}</button>
        {onReadlist && <button className="home-button" disabled={busy || readlistPending || readlisted} onClick={onReadlist} type="button" aria-busy={readlistPending}>{readlistPending ? <CwSpinner size={15} /> : readlistFailed ? <BookX size={15} /> : readlisted ? <BookOpenCheck size={15} /> : <BookOpen size={15} />}{readlistPending ? "正在加入 Readlist…" : readlistFailed ? "Readlist 加入失败" : readlisted ? "已加入 Readlist" : "加入 Readlist"}</button>}
        <button className="home-button" disabled={busy} onClick={onTodo} type="button"><Plus size={15} />加入待办</button>
        <button className="home-button is-primary" disabled={busy || Boolean(aiUnavailable)} onClick={onResearch} type="button" title={aiUnavailable || "使用你的积分，在对话中继续研究"}><Sparkles size={15} />{researchBusy ? "正在打开对话…" : "继续研究"}</button>
      </div>
    </div>
    <article {...cardProps(() => feedCardContext(event))} className="home-detail-article">
      <header className="home-detail-heading">
        <div className="home-detail-eyebrow"><span>{event.category}</span><Layers3 size={14} />{new Set(event.sources.map(s => s.sourceName)).size} 个来源 · {event.sources.length} 篇报道<span>· {timeLabel(Math.max(...event.sources.map(s => s.publishedAt)))} 更新</span></div>
        <h1>{event.title}</h1>
        <p className="home-detail-context">{event.reason}<span>{aiUnavailable || "速读与继续研究使用你的积分，结果保存在对话中。"}</span></p>
      </header>
      <div className="home-detail-overview">
        <section className="home-detail-summary"><h2><Sparkles size={16} />{analysis ? "AI 总结" : "来源摘要"}</h2>
          <p>{summary || "当前只有标题和链接，请先打开原文查看内容。"}</p>
          {!analysis && <small className="home-muted">尚无综合解读，以下保留原始报道供你核对。</small>}
          {analysis && analysis.sourceIds.length < event.sources.length ? <small className="home-muted">解读基于 {analysis.sourceIds.length} 篇代表报道。</small> : null}
        </section>
        <SourceImage key={event.id} event={event} detail eager paused />
      </div>
      {analysis && <div className="home-detail-analysis">
        {analysis.facts.length > 0 && <section><h2>来源中的事实</h2><ul>{analysis.facts.map((fact, index) => <li key={index}>{fact.text}{references(fact)}</li>)}</ul></section>}
        {analysis.implications.length > 0 && <section><h2>这件事意味着什么</h2>{analysis.implications.map((item, index) => <div key={index}><p>{item.text}{references(item)}</p><span className="home-confidence">AI 推断 · 把握程度{{ low: "低", medium: "中", high: "高" }[item.confidence]}</span></div>)}</section>}
        {analysis.disagreements.length > 0 && <section><h2>不同来源的分歧</h2>{analysis.disagreements.map((item, index) => <p key={index}>{item.text}{references(item)}</p>)}</section>}
        {analysis.questions.length > 0 && <section><h2>还需要验证什么</h2><ul>{analysis.questions.map(q => <li key={q}>{q}</li>)}</ul></section>}
      </div>}
      <section className="home-detail-sources"><div className="home-detail-sources-toolbar"><h2>相关报道 <span>{event.sources.length}</span></h2>{onRead && <FeedReading key={event.id} event={event} busy={busy} unavailable={aiUnavailable} onRead={onRead} />}</div>
        <div className="home-detail-source-grid">{event.sources.map((source, index) => <a {...cardProps(() => sourceCardContext(source))} id={`home-source-${index}`} key={`${source.kind}:${source.id}`} href={safeSourceUrl(source.url) ?? undefined} target={onOpenSource ? undefined : "_blank"} rel="noreferrer noopener" onClick={e => { if (onOpenSource) { e.preventDefault(); onOpenSource(source); } }}><div><span>{index + 1}. {source.sourceName} · {timeLabel(source.publishedAt)}</span><h3>{source.title}</h3>{source.summary ? <p>{source.summary}</p> : null}</div><ArrowUpRight size={16} /></a>)}</div>
      </section>
      <p className="home-detail-disclosure">AI 解读供参考，点击报道可在内置浏览器核对原文。</p>
    </article>
  </section>;
}
