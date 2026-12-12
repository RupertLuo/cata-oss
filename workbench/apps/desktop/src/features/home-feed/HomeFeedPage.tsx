// Boundary: home workspace projection; persistent actions use the existing account-bound clients.
import { ArrowRight, Fingerprint, RotateCw, Search, Sparkles, ThumbsDown, ThumbsUp } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordProductTelemetry } from "../../platform/product-telemetry";
import type { SelectedChannelFeatureBinding } from "../../state/selected-channel/binding";
import type { TodoCommands } from "../todos/useTodoResource";
import { sourceKey, useLibrary } from "../library/LibraryContext";
import type { TransferSourceRef } from "../../local-backend/transfer-station";
import { FeedPreferences } from "./FeedPreferences";
import { FeedSearch } from "./FeedSearch";
import { FeedCard } from "./FeedCard";
import { FeedSourceReader } from "./FeedSourceReader";
import { FeedDetail } from "./FeedDetail";
import { HomeTodoPanel, newFeedTodo } from "./HomeTodoPanel";
import { sourceEvents, sourceRef, safeSourceUrl, type FeedEvent, type FeedSource } from "./feed-model";
import { useVisibleFeedMedia } from "./useVisibleFeedMedia";
import { FeedMediaScrollAnchor } from "./FeedMediaScrollAnchor";
import { useHomeFeed } from "./useHomeFeed";
import { FlashCarousel } from "./FlashCarousel";
import { useUserGuide } from "../user-guide/UserGuideContext";
import "./home-feed.css";
import "./home-stories.css";
import "./home-rail.css";
import "./feed-detail.css";

const feedFailure = (error: unknown) => toAppFailure(error, {
  status: null, code: "home_feed_operation_failed", message: "首页内容暂不可用。",
  action: "请稍后重试。", retryable: true, diagnostic: null,
});

export interface HomeFeedPageProps {
  active: boolean;
  savedView?: boolean;
  initialEvent?: FeedEvent;
  onBackToLibrary?: () => void;
  binding: SelectedChannelFeatureBinding;
  readOnly: boolean;
  todos?: TodoCommands;
  onTodoCountChange(count: number): void;
  onSources(tab: "wechat" | "rss" | "followedCompanies"): void;
  onResearch(event: FeedEvent): Promise<void>;
  onRead?(source: FeedSource): Promise<void>;
  aiUnavailable?: string;
}

export function HomeFeedPage({ active, savedView = false, initialEvent, onBackToLibrary, binding, readOnly, todos, onTodoCountChange, onSources, onResearch, onRead, aiUnavailable }: HomeFeedPageProps) {
  const openGuide = useUserGuide();
  const remote = useHomeFeed(binding.home.actions, binding.authorityKey, active);
  const library = useLibrary();
  const [readerSource, setReaderSource] = useState<FeedSource | null>(null);
  const feedRoot = useRef<HTMLDivElement>(null);
  const readerOrigin = useRef({ top: 0, listTop: 0, sourceId: "" });

  const receiveFeed = library?.receiveFeed;
  useEffect(() => {
    if (remote.latestFeed) receiveFeed?.(remote.latestFeed);
  }, [remote.latestFeed, receiveFeed]);
  const migrating = useRef(new Set<string>());
  useEffect(() => {
    if (!active || readOnly || !remote.latestFeed || !library) return;
    const feed = remote.latestFeed;
    const candidates = [...feed.events, ...(feed.history ?? []).map(h => h.event)];
    for (const id of feed.legacySavedEventIds ?? []) {
      const key = `${binding.authorityKey}:${id}`;
      const event = candidates.find(e => e.id === id);
      if (!event || migrating.current.has(key) || !event.sources.some(source => {
        const ref = sourceRef(source);
        return ref && library.binding.state.items.some(item => item.sourceKey === sourceKey(ref) && item.favoritedAt != null);
      })) continue;
      migrating.current.add(key);
      void remote.feedback(id, "save").then(ok => { if (!ok) migrating.current.delete(key); });
      break;
    }
  }, [active, readOnly, remote.latestFeed, remote.feedback, library, binding.authorityKey]);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const [searchResults, setSearchResults] = useState<FeedEvent[] | null>(null);
  useEffect(() => { setSearchResults(null); setSearchQuery(""); setSearchOpen(false); }, [binding.authorityKey]);
  const [archive, setArchive] = useState<FeedEvent[]>([]);
  const [archiveCursor, setArchiveCursor] = useState<string | null>(null);
  const [archiveDone, setArchiveDone] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const archivePending = useRef(false);
  useEffect(() => { setArchive([]); setArchiveCursor(null); setArchiveDone(false); setArchiveBusy(false); archivePending.current=false; }, [binding.authorityKey]);
  const [filter, setFilter] = useState("all");
  const [sort, setSort] = useState("recommended");
  const [historyView, setHistoryView] = useState(false);
  const [visibleCount, setVisibleCount] = useState(24);
  useEffect(() => { setVisibleCount(24); }, [filter, sort, historyView, searchResults, binding.authorityKey]);
  const [selectedDetail, setSelectedDetail] = useState<{ owner: string; event: FeedEvent } | null>(() => initialEvent ? { owner: binding.authorityKey, event: initialEvent } : null);
  const detail = selectedDetail?.owner === binding.authorityKey
    ? (savedView ? selectedDetail.event : remote.latestFeed?.events.find(event => event.id === selectedDetail.event.id)
      ?? remote.latestFeed?.events.find(event => event.sources.some(source => selectedDetail.event.sources.some(old => old.kind === source.kind && old.id === source.id)))
      ?? selectedDetail.event) : null;
  const setDetail = (event: FeedEvent | null) => setSelectedDetail(event ? { owner: binding.authorityKey, event } : null);
  const [busy, setBusy] = useState(false);
  const [researchBusy, setResearchBusy] = useState(false);
  const operationPending = useRef(false);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const [todoRevision, setTodoRevision] = useState(0);
  const generation = useRef(0);
  const loadSequence = useRef(0);
  const lastCard = useRef<HTMLElement | null>(null);
  const lastScroll = useRef(0);
  const paneRef = useRef<HTMLElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const lastEventId = useRef<string | null>(null);
  useEffect(() => { generation.current += 1; operationPending.current = false; setBusy(false); setResearchBusy(false); setNotice(""); setFailure(null); return () => { generation.current += 1; }; }, [binding.authorityKey]);
  const reload = useCallback(async () => {
    const owner = generation.current;
    const sequence = ++loadSequence.current;
    setLoading(true); setFailure(null);
    const results = await Promise.allSettled([binding.wechat.actions.load(), binding.rss.actions.load()]);
    if (owner !== generation.current || sequence !== loadSequence.current) return;
    const rejected = results.find(r => r.status === "rejected");
    if (rejected?.status === "rejected") setFailure(feedFailure(rejected.reason));
    setLoading(false);
  }, [binding.wechat.actions, binding.rss.actions]);
  useEffect(() => {
    if (active && !savedView) void reload();
  }, [active, reload, savedView]);
  const events = useMemo(() => (savedView ? (remote.feed?.savedCollections ?? []).map(c => c.event) : historyView ? (remote.feed?.history ?? []).map(h => h.event) : remote.feed ? remote.feed.events.filter(event => event.analysis !== null || event.sources.length > 1 || Boolean(event.summary?.trim())) : binding.home.actions.readFeed ? [] : sourceEvents(binding)).filter(event => event.sources.every(s => s.kind !== "flash")), [remote.feed, binding, historyView, savedView]);
  const filtered = useMemo(() => {
    const sourceIds = new Set(events.flatMap(e => e.sources.map(s => `${s.kind}:${s.id}`)));
    const combined = historyView || savedView ? events : [...events, ...archive.filter(e => !e.sources.some(s => sourceIds.has(`${s.kind}:${s.id}`)))];
    const values = (searchResults ?? combined).filter(e => filter === "all" || e.sources.some(s => s.kind === filter));
    const ordered = [...values].sort((a,b) => sort === "latest" && !historyView ? Math.max(...b.sources.map(s=>s.publishedAt))-Math.max(...a.sources.map(s=>s.publishedAt)) : 0);
    return ordered;
  }, [events,filter,sort,historyView,savedView,searchResults,archive]);
  const visible = filtered.slice(0, historyView ? 100 : visibleCount);
  useVisibleFeedMedia(paneRef, visible, active && !detail && !savedView && !readOnly, binding.authorityKey, remote.prioritizeMedia);
  const mediaKey = JSON.stringify(visible.map(event => event.sources.map(source => source.imageUrl)));
  const mediaLayoutKey = JSON.stringify([binding.authorityKey, filter, sort, historyView, savedView, visible.map(event => event.id)]);
  const magazine = !searchResults && !historyView && !savedView && visible.length >= 5;
  const canArchive = !historyView && !savedView && !searchResults && !archiveDone && Boolean(binding.home.actions.feedArchive);
  const loadArchive = useCallback(async () => {
    if (!binding.home.actions.feedArchive || archivePending.current) return;
    const owner = generation.current; archivePending.current=true; setArchiveBusy(true); setFailure(null);
    try {
      const page=await binding.home.actions.feedArchive(archiveCursor);
      if(owner!==generation.current)return;
      setArchive(old => { const ids=new Set(old.map(e=>e.id));return [...old,...page.events.filter(e=>!ids.has(e.id))]; });
      setArchiveCursor(page.nextCursor); setArchiveDone(page.nextCursor===null); setVisibleCount(count=>count+24);
    } catch(error) { if(owner===generation.current)setFailure(feedFailure(error)); }
    finally { if(owner===generation.current){archivePending.current=false;setArchiveBusy(false);} }
  }, [binding.home.actions.feedArchive,archiveCursor]);
  useEffect(() => {
    const target = loadMoreRef.current;
    if (!active || detail || historyView || !target || (visibleCount >= filtered.length && (!canArchive || archiveBusy || failure))) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      if(visibleCount < filtered.length) setVisibleCount(count => count + 24); else void loadArchive();
    }, { root: paneRef.current, rootMargin: "600px 0px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [active, detail?.id, historyView, visibleCount, filtered.length, canArchive, archiveBusy, failure, loadArchive]);
  const savedCollection = (event: FeedEvent) => remote.feed?.savedCollections?.find(c => c.event.id === event.id)
    ?? (!savedView ? remote.feed?.savedCollections?.find(c => c.event.sources.some(old => event.sources.some(source => source.kind === old.kind && source.id === old.id))) : undefined);
  const isSaved = (event: FeedEvent) => (savedView && remote.feed === null) || Boolean(savedCollection(event));
  const run = async (operation: () => Promise<void>, research = false) => {
    if (operationPending.current || readOnly) return;
    operationPending.current = true;
    setResearchBusy(research);
    const owner = generation.current;
    setBusy(true); setFailure(null); setNotice("");
    try { await operation(); } catch (error) { if (owner === generation.current) setFailure(feedFailure(error)); }
    finally { if (owner === generation.current) { operationPending.current = false; setBusy(false); setResearchBusy(false); } }
  };
  // Saves are per event: one slow collection write must not lock every other card.
  const savingRef = useRef(new Set<string>());
  const [savingIds, setSavingIds] = useState<string[]>([]);
  const save = async (event: FeedEvent) => {
    if (readOnly || savingRef.current.has(event.id)) return;
    const owner = generation.current;
    savingRef.current.add(event.id);
    setSavingIds([...savingRef.current]); setFailure(null); setNotice("");
    try {
      const existing = savedCollection(event);
      if (!await remote.feedback(existing?.event.id ?? event.id, existing ? "unsave" : "save")) throw new Error("收藏集合未保存，请重试");
      if (owner !== generation.current) return;
      if (savedView && existing) { setDetail(null); onBackToLibrary?.(); }
      setNotice(existing ? "已取消收藏集合" : `已收藏整个事件集合，包含 ${event.sources.length} 篇报道`);
    } catch (error) {
      if (owner === generation.current) setFailure(feedFailure(error));
    } finally {
      savingRef.current.delete(event.id);
      if (owner === generation.current) setSavingIds([...savingRef.current]);
    }
  };
  // Readlist is article-scoped: an event joins as each of its reports; reports already listed are left untouched.
  const eventRefs = (event: FeedEvent) => event.sources.flatMap(source => { const ref = sourceRef(source); return ref ? [ref] : []; });
  const readlistItem = (ref: TransferSourceRef) => library?.binding.state.items.find(item => item.sourceKey === sourceKey(ref) && item.inReadlist !== false);
  // A report still needs work until it is listed, or while its failure can be retried; a failure never counts as added.
  const refsToAdd = (event: FeedEvent) => eventRefs(event).filter(ref => { const item = readlistItem(ref); return !item || (item.status === "failed" && Boolean(item.error?.retryable)); });
  const inReadlist = (event: FeedEvent) => eventRefs(event).length > 0 && refsToAdd(event).length === 0;
  const readlistFailed = (event: FeedEvent) => eventRefs(event).some(ref => readlistItem(ref)?.status === "failed");
  const readlistRef = useRef(new Set<string>());
  const [readlistIds, setReadlistIds] = useState<string[]>([]);
  // The library commits only its newest in-flight save snapshot, so cards take turns or they drop each other's reports.
  const readlistQueue = useRef<Promise<void>>(Promise.resolve());
  const saveLibrary = library?.binding.actions.saveLibrary;
  const canReadlist = !readOnly && Boolean(saveLibrary);
  const addToReadlist = async (event: FeedEvent) => {
    if (readOnly || !saveLibrary || readlistRef.current.has(event.id)) return;
    const owner = generation.current;
    readlistRef.current.add(event.id);
    setReadlistIds([...readlistRef.current]); setFailure(null); setNotice("");
    try {
      const job = readlistQueue.current.then(async () => {
        for (const ref of refsToAdd(event)) { const item = readlistItem(ref); if (item) await library?.binding.actions.retry(item.id); else await saveLibrary(ref, false); }
      });
      readlistQueue.current = job.catch(() => undefined);
      await job;
      if (owner === generation.current) {
        recordProductTelemetry({ eventId: `home-feed:readlist:${event.id}`, module: "home_feed", action: "readlist_added", success: true });
      }
    } catch (error) {
      if (owner === generation.current) {
        setFailure(feedFailure(error));
        recordProductTelemetry({ eventId: `home-feed:readlist:${event.id}`, module: "home_feed", action: "readlist_failed", success: false, errorCode: "readlist_add_failed" });
      }
    } finally {
      readlistRef.current.delete(event.id);
      if (owner === generation.current) setReadlistIds([...readlistRef.current]);
    }
  };
  const readlistAction = (event: FeedEvent) => canReadlist && eventRefs(event).length > 0 ? () => void addToReadlist(event) : undefined;
  const addTodo = (event: FeedEvent) => run(async () => {
    if (!todos) throw new Error("待办服务暂不可用");
    const owner = generation.current;
    const current = await todos.readTodos();
    if (owner !== generation.current) return;
    const notes = event.sources.map(s => `${s.sourceName}：${s.url}`).join("\n");
    if (current.items.some(t => !t.completed && t.notes === notes)) { setNotice("该事件已在待办中"); return; }
    const result = await todos.updateTodos({ expectedRevision: current.revision, items: [...current.items, newFeedTodo(event.title, notes)] });
    if (owner !== generation.current) return;
    onTodoCountChange(result.items.filter(t => !t.completed).length);
    setTodoRevision(r => r + 1); setNotice("已加入待办");
  });
  const open = (event: FeedEvent) => {
    lastCard.current = document.activeElement as HTMLElement;
    lastScroll.current = paneRef.current?.scrollTop ?? 0;
    const keys=new Set(event.sources.map(s=>`${s.kind}:${s.id}`));
    const latest=savedView ? event : remote.latestFeed?.events.find(e=>e.id===event.id)
      ?? remote.latestFeed?.events.find(e=>e.sources.some(s=>keys.has(`${s.kind}:${s.id}`))) ?? event;
    lastEventId.current=latest.id;
    setDetail(latest);
    requestAnimationFrame(() => { if (feedRoot.current) feedRoot.current.scrollTop = 0; });
    if (!readOnly) void remote.feedback(latest.id, "read");
  };
  const back = () => { if (onBackToLibrary) { onBackToLibrary(); return; } setDetail(null); requestAnimationFrame(() => {
    const card=Array.from(paneRef.current?.querySelectorAll<HTMLElement>("[data-feed-event-id]") ?? []).find(node=>node.dataset.feedEventId===lastEventId.current);
    const target=card?.querySelector<HTMLButtonElement>(".home-cover-open") ?? lastCard.current;
    if(target?.isConnected) target.focus({preventScroll:true});
    if(paneRef.current) paneRef.current.scrollTop=lastScroll.current;
  }); };
  const openSource = (source: FeedSource) => {
    if (!safeSourceUrl(source.url)) return;
    readerOrigin.current = { top: feedRoot.current?.scrollTop ?? 0, listTop: paneRef.current?.scrollTop ?? 0, sourceId: `${source.kind}:${source.id}` };
    setReaderSource(source);
  };
  const closeSource = () => {
    setReaderSource(null);
    requestAnimationFrame(() => {
      const index = detail?.sources.findIndex(s => `${s.kind}:${s.id}` === readerOrigin.current.sourceId) ?? -1;
      if (index >= 0) document.getElementById(`home-source-${index}`)?.focus({ preventScroll: true });
      if (feedRoot.current) feedRoot.current.scrollTop = readerOrigin.current.top;
      if (paneRef.current) paneRef.current.scrollTop = readerOrigin.current.listTop;
    });
  };
  if (readerSource) return <div className="home-feed-source-reader"><FeedSourceReader key={`${readerSource.kind}:${readerSource.id}`} source={readerSource} active={active} onBack={closeSource} /></div>;
  const displayedFailure = failure ?? (remote.error ? feedFailure(remote.error) : null) ?? binding.wechat.state.articlesFailure ?? binding.rss.state.articlesFailure;
  return <div ref={feedRoot} className={`home-feed${detail ? " is-detail" : ""}${savedView ? " home-feed-saved" : ""}`} data-testid="home-feed">
    {displayedFailure ? <ErrorNotice compact context="部分内容暂时不可用，已保留其他来源" failure={displayedFailure} /> : null}
    {notice && <div className="library-toast" role="status">{notice}<button aria-label="关闭首页反馈" onClick={() => setNotice("")} type="button">×</button></div>}
    {detail ? <FeedDetail onOpenSource={openSource} onRead={onRead ? source => void run(() => onRead(source), true) : undefined} savedView={savedView} event={detail} canSave={Boolean(binding.home.actions.feedbackFeed)} saved={isSaved(detail)} saving={savingIds.includes(detail.id)} readlisted={inReadlist(detail)} readlistFailed={readlistFailed(detail)} readlistPending={readlistIds.includes(detail.id)} onReadlist={readlistAction(detail)} busy={busy || readOnly} researchBusy={researchBusy} aiUnavailable={aiUnavailable} onBack={back} onSave={() => void save(detail)} onTodo={() => void addTodo(detail)} onResearch={() => void run(() => onResearch(detail), true)} preferences={binding.home.actions.feedbackFeed ? <div className="home-detail-preferences" role="group" aria-label="推荐偏好">
      {([["more", "喜欢，多看这类", ThumbsUp], ["less", "不喜欢，少看这类", ThumbsDown]] as const).map(([kind, label, Icon]) => <button className="home-icon-button" aria-label={label} title={label} disabled={busy || readOnly} type="button" key={kind} onClick={() => void run(async () => { if (!await remote.feedback(detail.id, kind)) throw new Error("推荐偏好未保存，请重试"); setNotice("已更新推荐偏好"); })}><Icon size={16} aria-hidden="true" /></button>)}
    </div> : undefined} /> : <>
      <div className="home-feed-columns"><FeedMediaScrollAnchor root={paneRef} mediaKey={mediaKey} layoutKey={mediaLayoutKey}><section ref={paneRef} className="home-feed-main" aria-label="聚合推荐" tabIndex={0}><div className="home-feed-toolbar" aria-label="信息流工具栏">
        <h2 className={savedView ? "home-saved-heading" : "home-feed-announcement"}>{searchResults ? "搜索结果" : savedView ? "事件集合" : historyView ? "最近阅读" : "为你推荐"}</h2>
        {!savedView && <div className="home-source-filters" role="group" aria-label="推荐来源">{[["all", "全部"], ["wechat", "公众号"], ["rss", "行业信息"]].map(([id, title]) => <button aria-pressed={!historyView && filter === id} key={id} onClick={() => { remote.applyUpdates(); setFilter(id); setHistoryView(false); }} type="button">{title}</button>)}<button aria-pressed={historyView} type="button" onClick={()=>{remote.applyUpdates();setFilter("all");setHistoryView(true);}}>最近阅读</button></div>}
        <span className="home-feed-count" aria-label={`${searchResults ? "搜索结果" : "当前内容"} ${filtered.length} 条`}>{filtered.length}<span> 条</span></span>
        {!savedView && <div className="home-feed-toolbar-actions">
          {remote.hasUpdates ? <button type="button" className="home-text-button home-feed-update" onClick={remote.applyUpdates} title="应用已整理的新内容">更新{remote.newCount > 0 ? ` · ${remote.newCount}` : ""}<ArrowRight size={13} /></button> : <button className="home-icon-button" aria-label="刷新推荐" title="刷新推荐" disabled={loading || readOnly} onClick={() => { void reload(); if (!readOnly) void remote.refresh(); }} type="button"><RotateCw size={15} /></button>}
          {!readOnly && binding.home.actions.searchFeed && <button ref={searchTrigger} className="home-icon-button" type="button" aria-label="搜索信息流" title="搜索事件、报道与收藏" aria-expanded={searchOpen} onClick={() => setSearchOpen(true)}><Search size={16} /></button>}
          <select aria-label="推荐排序" title="推荐排序" value={sort} onChange={e => { remote.applyUpdates(); setSort(e.target.value); }}><option value="recommended">推荐排序</option><option value="latest">最新发布</option></select>
          {!readOnly && binding.home.actions.feedPreferences && <FeedPreferences compact key={`preferences:${binding.authorityKey}`} load={binding.home.actions.feedPreferences} sync={binding.home.actions.feedSync} onSaved={() => { void remote.refresh(); }} />}
        </div>}
      </div>
        {!savedView && remote.feed?.status === "failed" && <p className="home-feed-toolbar-status" role="status">{remote.feed.failure === "home_feed_ai_budget_exhausted" ? "今日自动分析额度已用完，已有内容可继续阅读；明日恢复。" : "部分分析待重试，已有内容可继续阅读。"}</p>}
        {!savedView && searchOpen && <FeedSearch key={`search:${binding.authorityKey}`} owner={binding.authorityKey} initialQuery={searchQuery} autoFocus search={readOnly ? undefined : binding.home.actions.searchFeed} onClose={() => { setSearchOpen(false); searchTrigger.current?.focus(); }} onResults={(value, query) => { setSearchResults(value); setSearchQuery(query); setFilter("all"); setHistoryView(false); }} />}
        {searchResults?.length === 0 ? <div className="home-feed-empty"><h2>没有找到相关事件</h2><p>试试公司、产品名称，或描述你想了解的主题。</p></div> : !savedView && !historyView && (loading || remote.feed?.status === "running") && events.length === 0 ? <div className="home-feed-skeleton" aria-label="正在加载推荐" aria-busy="true">{Array.from({ length: 4 }, (_, i) => <div key={i} />)}</div> : filtered.length ? <>
          {magazine && <div className="home-edition-hero">{visible.slice(0,5).map((event,index) => <FeedCard onOpenSource={openSource} key={event.id} event={event} featured={index === 0} variant={index === 0 ? "lead" : "mini"} saved={isSaved(event)} saving={savingIds.includes(event.id)} canSave={!readOnly && Boolean(binding.home.actions.feedbackFeed)} onOpen={() => open(event)} onSave={() => void save(event)} readlisted={inReadlist(event)} readlistFailed={readlistFailed(event)} readlistPending={readlistIds.includes(event.id)} onReadlist={readlistAction(event)} />)}</div>}
          {(!magazine || visible.length > 5) && <>{magazine && <h2 className="home-section-label">更多动态<span>持续关注，发现新的进展</span></h2>}<div className="home-event-grid">{visible.slice(magazine ? 5 : 0).map(event => <FeedCard onOpenSource={openSource} key={event.id} event={event} featured={false} variant="card" saved={isSaved(event)} saving={savingIds.includes(event.id)} canSave={!readOnly && Boolean(binding.home.actions.feedbackFeed)} onOpen={() => open(event)} onSave={() => void save(event)} readlisted={inReadlist(event)} readlistFailed={readlistFailed(event)} readlistPending={readlistIds.includes(event.id)} onReadlist={readlistAction(event)} />)}</div></>}
        </> : <div className="home-feed-empty"><Fingerprint size={30} /><h2>{savedView ? "还没有收藏的事件集合" : historyView ? "还没有阅读记录" : "从你的关注，开始聚合"}</h2><p>{savedView ? "在推荐卡片或详情中点击收藏，将整组报道和解读保存在这里。" : historyView ? "读过的事件会保留在这里，最多 100 条、30 天；重要内容可以收藏。" : "关注公众号或查看行业订阅，新内容会出现在这里。"}</p><div><button className="home-button is-primary" onClick={() => onSources("wechat")} type="button">关注公众号</button><button className="home-button" onClick={() => onSources("rss")} type="button">浏览行业信息</button>{!savedView && !historyView && openGuide && <button className="home-text-button" onClick={() => openGuide("feed")} type="button">不知道从哪开始？查看使用指引</button>}</div></div>}
        {!historyView && (visible.length < filtered.length || canArchive) ? <div ref={loadMoreRef} className="home-feed-note" role="status">{archiveBusy ? "正在读取更早的事件…" : failure ? <button type="button" className="home-text-button" onClick={()=>void loadArchive()}>重试加载</button> : "继续向下浏览，自动加载更多"}</div> : null}
        <p className="home-feed-note"><Sparkles size={12} />{events.some(e => e.analysis !== null) ? "同一事件合并展示 · 推荐与你相关的报道" : "正在整理关注的信息源，完成后呈现聚合事件与解读"}</p>
      </section></FeedMediaScrollAnchor>{!savedView && <aside className="home-feed-right" aria-label="待办与实时快讯">{todos ? <HomeTodoPanel key={todoRevision} active={active} commands={todos} readOnly={readOnly} onCountChange={onTodoCountChange} /> : <section><h2>待办</h2><p className="home-muted">待办服务暂不可用</p></section>}<FlashCarousel flash={remote.feed?.flash} active={active} /></aside>}</div>
    </>}
  </div>;
}
