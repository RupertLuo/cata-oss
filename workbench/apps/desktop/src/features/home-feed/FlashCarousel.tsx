import { useConversationCard } from "../card-conversation/CardConversationContext";
import { sourceCardContext } from "./card-context";
import { useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronLeft, ChevronRight, Pause, Play, Radio } from "lucide-react";
import type { HomeFeedResource } from "../../local-backend/selected-channel/home/feed";

function FlashText({ text }: { text: string }) {
  const headline = text.match(/^[【〖]([^】〗]+)[】〗]\s*([\s\S]*)$/);
  return headline ? <><strong>{headline[1]}</strong>{headline[2] && <span>{headline[2]}</span>}</> : <span>{text}</span>;
}
export function FlashCarousel({ flash, active }: { flash?: HomeFeedResource["flash"]; active: boolean }) {
  const cardProps = useConversationCard();
  const [anchor, setAnchor] = useState<string | null>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [hidden, setHidden] = useState(document.hidden);
  const [reducedMotion, setReducedMotion] = useState(false);
  const items = flash?.items.slice(0, 30) ?? [];
  const index = Math.max(0, items.findIndex(item => item.id === anchor));
  const current = items[index];
  const nextId = items.length > 1 ? items[(index + 1) % items.length].id : null;
  const hold = paused || hover || focus || Boolean(expanded) || hidden || reducedMotion;
  useEffect(() => {
    const visibility = () => setHidden(document.hidden);
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const motion = () => setReducedMotion(media?.matches ?? false);
    motion(); document.addEventListener("visibilitychange", visibility); media?.addEventListener?.("change", motion);
    return () => { document.removeEventListener("visibilitychange", visibility); media?.removeEventListener?.("change", motion); };
  }, []);
  const scrollToItem = (position: number) => {
    const list = timeline.current;
    const row = list?.children[position] as HTMLElement | undefined;
    const first = list?.firstElementChild as HTMLElement | null;
    if (list && row && first) list.scrollTop = row.offsetTop - first.offsetTop;
  };
  useEffect(() => {
    if (!active || hold || !nextId) return;
    const timer = setTimeout(() => { setAnchor(nextId); scrollToItem((index + 1) % items.length); }, 8000);
    return () => clearTimeout(timer);
  }, [active, hold, nextId, index, items.length]);
  const resetScroll = () => { if (timeline.current) timeline.current.scrollTop = 0; setScrolled(false); };
  const move = (step: number) => { const position = Math.max(0, Math.min(items.length - 1, index + step)); setPaused(true); setExpanded(null); setAnchor(items[position]?.id ?? null); scrollToItem(position); };
  const connected = Boolean(flash?.updatedAtMs && !flash.failure);
  return <section className="home-live" aria-label="7×24 快讯" onMouseEnter={() => { setHover(true); if (current) setAnchor(current.id); }} onMouseLeave={() => setHover(false)} onFocus={() => { setFocus(true); if (current) setAnchor(current.id); }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false); }}>
    <header><h2>7×24 快讯 <span className={`home-live-status ${connected ? "" : "is-offline"}`}><i />{connected ? "直播" : "离线"}</span></h2>{items.length > 1 && <button className="home-icon-button" type="button" aria-label={paused ? "继续快讯轮播" : "暂停快讯轮播"} title={paused ? "继续自动播报" : "暂停自动播报"} onClick={() => setPaused(v => !v)}>{paused ? <Play size={14} /> : <Pause size={14} />}</button>}</header>
    <div className="home-live-byline"><span>新浪财经</span><span>{paused || reducedMotion ? "手动阅读" : hover || focus || expanded ? "阅读中 · 暂停滚动" : "自动播报"}</span></div>
    {current ? <><div ref={timeline} className="home-live-timeline" onScroll={e => setScrolled(e.currentTarget.scrollTop > 1)} tabIndex={0} aria-label="快讯时间轴">{items.map((item, offset) => {
      const text = item.summary?.trim() || item.title;
      const isExpanded = expanded === item.id;
      return <article {...cardProps(() => sourceCardContext(item))} className={`home-live-story ${offset === index ? "is-current" : ""} ${isExpanded ? "is-expanded" : ""}`} key={item.id}>
        <time dateTime={new Date(item.publishedAt).toISOString()} title={new Date(item.publishedAt).toLocaleString("zh-CN")}>{new Date(item.publishedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>
        <div className="home-live-copy"><a href={item.url} target="_blank" rel="noreferrer"><FlashText text={text} /></a>{text.length > 60 && <button className="home-live-expand" type="button" aria-expanded={isExpanded} onClick={() => { setAnchor(current.id); setExpanded(isExpanded ? null : item.id); }}>{isExpanded ? "收起" : "展开全文"}</button>}</div>
      </article>;
    })}</div><div className="home-live-navigation"><button className="home-live-latest" disabled={index === 0 && !scrolled} onClick={() => { resetScroll(); setAnchor(null); setPaused(false); setExpanded(null); }} type="button"><ArrowUp size={12} />回到最新</button><div><span>最近 {items.length} 条</span><button className="home-icon-button" aria-label="较新快讯" disabled={index === 0} onClick={() => move(-4)} type="button"><ChevronLeft size={14} /></button><button className="home-icon-button" aria-label="较早快讯" disabled={index + 4 >= items.length} onClick={() => move(4)} type="button"><ChevronRight size={14} /></button></div></div></> : <div className="home-live-empty"><Radio size={22} /><p>等待快讯更新</p><span>有新消息时会自动显示</span></div>}
    {flash?.failure && <p className="home-live-error" role="status">连接暂时中断，已保留最近快讯</p>}
  </section>;
}
