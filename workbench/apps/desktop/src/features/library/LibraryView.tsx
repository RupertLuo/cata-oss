import { libraryFailure } from "./failure";
import {
  useMemo,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type MouseEvent,
} from "react";
import {
  Bookmark,
  Layers,
  BookOpen,
  FileText,
  Search,
  Star,
  X,
  Trash2,
  RotateCw,
  Plus,
  Check,
} from "lucide-react";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { LibraryDeleteDialog } from "./LibraryDeleteDialog";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { CwSpinner } from "../../ui/components/feedback/Loading";
import { type AppFailure } from "../../local-backend/app-failure";
import type {
  TransferStationItem,
} from "../../local-backend/transfer-station";
import { writeTransferStationItem } from "../../platform/transfer-station-drag";
import type { FeedEvent } from "../../local-backend/selected-channel/home/feed";
import { collectionReferenceId } from "./collection-context";
import { useLibrary } from "./LibraryContext";

import { useLibraryPreview } from "./useLibraryPreview";
import { LibraryPreview } from "./LibraryPreview";
import { libraryType, wouldDelete, sourceLabels, readPreference, storePreference, type LibraryTab, type ChangeAction } from "./library-presentation";
export { libraryType, wouldDelete, type LibraryTab } from "./library-presentation";

export function LibraryView({
  compact = false,
  titlebarLeading,
  embedded = false,
  readOnly = false,
  initialTab,
  onOpenCollection,
}: {
  compact?: boolean;
  embedded?: boolean;
  readOnly?: boolean;
  initialTab?: LibraryTab;
  onOpenCollection?: (event: FeedEvent) => void;
  titlebarLeading?: ReactNode;
}) {
  const library = useLibrary();
  const preferenceKey = "catalyst:library-tab";
  const [tab, setTab] = useState<LibraryTab>(() =>
    initialTab ?? (!compact && readPreference(preferenceKey, "readlist") === "favorites"
      ? "favorites"
      : "readlist"),
  );
  const [query, setQuery] = useState("");
  const [type, setType] = useState("");
  const [source, setSource] = useState("");
  const [days, setDays] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState<{
    ids: string[];
    action: ChangeAction;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const anchor = useRef<string | null>(null);
  const items = library?.binding.state.items ?? [];
  const collectionsStatus = library?.collectionsStatus ?? "ready";
  const ensureCollections = library?.ensureCollections;
  // Reopening the library is also how a failed read is retried; it costs nothing once one succeeded.
  useEffect(() => { ensureCollections?.(); }, [ensureCollections]);
  const collections = tab === "favorites" ? (library?.collections ?? []).filter(({ event, savedAt }) =>
    `${event.title} ${event.sources.map(source => `${source.title} ${source.sourceName}`).join(" ")}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    && (!type || type === "事件集合") && (!source || event.sources.some(entry => entry.kind === source))
    && (!days || savedAt >= Date.now() - Number(days) * 86400000)
  ) : [];
  const previewController = useLibraryPreview(items, library?.binding.actions.resolve, setFailure);
  const { preview, previewLoading } = previewController;
  const filtered = useMemo(
    () =>
      items
        .filter((item) => {
          if (
            tab === "readlist"
              ? item.inReadlist === false
              : item.favoritedAt == null
          )
            return false;
          return (
            `${item.title} ${sourceLabels[item.sourceKind]}`
              .toLocaleLowerCase()
              .includes(query.trim().toLocaleLowerCase()) &&
            (!type || libraryType(item) === type) &&
            (!source || item.sourceKind === source) &&
            (!days || item.createdAt >= Date.now() - Number(days) * 86400000)
          );
        })
        .sort(
          (a, b) =>
            (tab === "readlist"
              ? b.createdAt - a.createdAt
              : (b.favoritedAt ?? 0) - (a.favoritedAt ?? 0)) ||
            a.id.localeCompare(b.id),
        ),
    [items, tab, query, type, source, days],
  );
  const entries = [
    ...filtered.map(item => ({ kind: "article" as const, item, date: tab === "favorites" ? item.favoritedAt ?? 0 : item.createdAt })),
    ...collections.map(collection => ({ kind: "collection" as const, collection, date: collection.savedAt })),
  ].sort((a, b) => b.date - a.date);
  if (!library) return embedded ? <p role="status" className="home-muted" style={{ padding: 24 }}>资料服务暂不可用，请稍后重试。</p> : null;
  const clearFilters = () => {
    setQuery("");
    setType("");
    setSource("");
    setDays("");
  };
  const changeTab = (value: LibraryTab) => {
    setTab(value);
    clearFilters();
    setSelected([]);
    if (!compact) storePreference(preferenceKey, value);
  };
  const run = async (operation: () => Promise<void>) => {
    if (busy || readOnly) return;
    setBusy(true);
    setFailure(null);
    try {
      await operation();
    } catch (error) {
      setFailure(libraryFailure(error));
    } finally {
      setBusy(false);
    }
  };
  const commit = async (
    ids: string[],
    action: ChangeAction,
    confirmed = false,
  ) => {
    if (readOnly) return;
    const eventIds = (library.collections ?? []).filter(collection => ids.includes(collectionReferenceId(collection.event.id))).map(collection => collection.event.id);
    const articleIds = ids.filter(id => !eventIds.some(eventId => collectionReferenceId(eventId) === id));
    if (articleIds.length) {
      if (!library.binding.actions.changeLibrary) throw new Error("library_unavailable");
      await library.binding.actions.changeLibrary(articleIds, action, confirmed);
    }
    if (action === "unfavorite") for (const eventId of eventIds) await library.removeCollection(eventId);
    setSelected([]);
    setPending(null);
  };
  const change = (ids: string[], action: ChangeAction) => {
    if (
      items.some((item) => ids.includes(item.id) && wouldDelete(item, action))
    )
      setPending({ ids, action });
    else void run(() => commit(ids, action));
  };
  const select = (id: string, event: MouseEvent) => {
    if (event.shiftKey && anchor.current) {
      const start = filtered.findIndex((item) => item.id === anchor.current);
      const end = filtered.findIndex((item) => item.id === id);
      setSelected((old) => [
        ...new Set([
          ...old,
          ...filtered
            .slice(Math.min(start, end), Math.max(start, end) + 1)
            .map((item) => item.id),
        ]),
      ]);
    } else {
      setSelected((old) =>
        old.includes(id) ? old.filter((entry) => entry !== id) : [...old, id],
      );
      anchor.current = id;
    }
  };
  const openPreview = async (
    item: TransferStationItem,
    event: MouseEvent<HTMLButtonElement>,
  ) => {
    if (!compact && (event.metaKey || event.ctrlKey || event.shiftKey)) {
      select(item.id, event);
      return;
    }
    await previewController.openPreview(item, event.currentTarget);
  };
  const closePreview = previewController.closePreview;
  const deleteCount = pending
    ? items.filter(
        (item) =>
          pending.ids.includes(item.id) && wouldDelete(item, pending.action),
      ).length
    : 0;
  return (
    <section
      className={`library-view${compact ? " is-sidebar" : ""}`}
      aria-label={compact ? "对话资料库" : "资料库"}
    >
      <header className="library-heading">
        {!compact && !embedded ? (
          <h1>
            {titlebarLeading}
            <Bookmark size={17} />
            资料库
          </h1>
        ) : null}
        {embedded ? <strong>{tab === "favorites" ? "已收藏" : "Readlist"} · {entries.length} 项</strong> : <CatalystTabs.Root value={tab} onValueChange={changeTab}>
          <CatalystTabs.List
            aria-label={compact ? "对话资料库视图" : "资料库视图"}
            className="library-tabs"
          >
            <CatalystTabs.Tab value="readlist">
              <BookOpen size={15} />
              Readlist{" "}
              <small>
                {items.filter((item) => item.inReadlist !== false).length}
              </small>
            </CatalystTabs.Tab>
            <CatalystTabs.Tab value="favorites">
              <Star size={15} />
              收藏{" "}
              <small>
                {items.filter((item) => item.favoritedAt != null).length + library.collections.length}
              </small>
            </CatalystTabs.Tab>
          </CatalystTabs.List>
        </CatalystTabs.Root>}
        {!compact ? <span className="library-heading-spacer" /> : null}
      </header>
      <div className="library-layout">
        <div className="library-main">
          {selected.length && !compact ? (
            <div className="library-toolbar">
              <strong>已选 {selected.length} 项</strong>
              <button
                disabled={busy || readOnly}
                onClick={() =>
                  change(
                    selected,
                    tab === "readlist" ? "favorite" : "unfavorite",
                  )
                }
              >
                {tab === "readlist" ? "批量收藏" : "批量取消收藏"}
              </button>
              {tab === "readlist" ? (
                <button
                  disabled={busy || readOnly}
                  onClick={() => change(selected, "removeReadlist")}
                >
                  批量移出
                </button>
              ) : null}
              <button onClick={() => setSelected([])}>取消选择</button>
            </div>
          ) : (
            <div className="library-toolbar">
              <label className="library-search">
                <Search size={15} />
                <input
                  aria-label="搜索资料"
                  placeholder="搜索标题或来源"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                {query ? (
                  <button aria-label="清除搜索" onClick={() => setQuery("")}>
                    <X size={13} />
                  </button>
                ) : null}
              </label>
              {!compact ? (
                <>
                  <select
                    aria-label="资料类型"
                    value={type}
                    onChange={(event) => setType(event.target.value)}
                  >
                    <option value="">全部类型</option>
                    {["PDF", "链接", "文档", "表格", "图片", "事件集合"].map((value) => (
                      <option key={value}>{value}</option>
                    ))}
                  </select>
                  <select
                    aria-label="进入来源"
                    value={source}
                    onChange={(event) => setSource(event.target.value)}
                  >
                    <option value="">全部来源</option>
                    {Object.entries(sourceLabels).map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="加入时间"
                    value={days}
                    onChange={(event) => setDays(event.target.value)}
                  >
                    <option value="">全部时间</option>
                    <option value="7">最近 7 天</option>
                    <option value="30">最近 30 天</option>
                    <option value="90">最近 90 天</option>
                  </select>
                  {query || type || source || days ? (
                    <button onClick={clearFilters}>清除筛选</button>
                  ) : null}
                </>
              ) : null}
            </div>
          )}
          {failure || library.binding.state.loadFailure ? (
            <ErrorNotice
              compact
              context="资料库操作失败"
              failure={failure ?? library.binding.state.loadFailure!}
            />
          ) : null}
          <div
            className="library-list"
            aria-busy={busy || library.binding.state.loadStatus === "loading"}
          >
            {tab === "favorites" && collectionsStatus === "error" ? <p role="status">集合暂时无法加载，请稍后重试。</p> : null}
            {entries.length ? (
              <>
                {!compact ? (
                  <div className="library-list-heading">
                    <input
                      type="checkbox"
                      aria-label="选择全部资料"
                      checked={entries.every(entry => selected.includes(entry.kind === "article" ? entry.item.id : collectionReferenceId(entry.collection.event.id)))}
                      onChange={(event) =>
                        setSelected(
                          event.target.checked
                            ? entries.map(entry => entry.kind === "article" ? entry.item.id : collectionReferenceId(entry.collection.event.id))
                            : [],
                        )
                      }
                    />
                    <span>资料</span>
                    <span>{entries.length} 项资料</span>
                  </div>
                ) : null}
                {entries.map(entry => {
                  if (entry.kind === "collection") {
                    const { event } = entry.collection;
                    const id = collectionReferenceId(event.id);
                    const added = library.selectedIds.includes(id);
                    const adding = library.pendingIds.includes(id);
                    return <div className="library-row library-collection-row" key={id} draggable={compact && !readOnly}
                      onDragStart={drag => writeTransferStationItem(drag.dataTransfer, id)}>
                      {!compact ? <input type="checkbox" aria-label={`选择 ${event.title}`} checked={selected.includes(id)} onChange={() => setSelected(old => old.includes(id) ? old.filter(value => value !== id) : [...old, id])} /> : null}
                      <div className="library-collection-content">
                        <button className="library-title" onClick={() => onOpenCollection?.(event)} disabled={!onOpenCollection}>
                          <span className="library-type"><Layers size={19} /><small>集合</small></span>
                          <span><strong>{event.title}</strong><small>事件集合 · {event.sources.length} 篇报道 · {new Date(entry.collection.savedAt).toLocaleDateString("zh-CN")}</small></span>
                        </button>
                        {compact ? <details><summary>查看集合内容</summary><ol>{event.sources.map(source => <li key={`${source.kind}:${source.id}`}>{source.title}<small>{source.sourceName}</small></li>)}</ol></details> : null}
                      </div>
                      <div className="library-row-actions">{compact ? <button className="library-add" disabled={readOnly || adding} aria-label={`${adding ? "正在加入" : added ? "取消加入" : "加入对话"} 集合 ${event.title}`} aria-pressed={added}
                        onClick={() => library.toggleReference(id)}>{adding ? <CwSpinner size={15} /> : added ? <Check size={15} /> : <Plus size={15} />}<span>{adding ? "加入中" : added ? "已加入" : "加入对话"}</span></button>
                        : <button className="is-favorite" disabled={busy || readOnly} aria-label={`取消收藏集合 ${event.title}`} onClick={() => void run(() => library.removeCollection(event.id))}><Star size={16} fill="currentColor" /></button>}</div>
                    </div>;
                  }
                  const item = entry.item;
                  const itemAdded = library.selectedIds.includes(item.id);
                  const itemAdding = library.pendingIds.includes(item.id);
                  return (
                  <div
                    className={`library-row${selected.includes(item.id) ? " is-selected" : ""}${selected.length ? " has-selection" : ""}`}
                    key={item.id}
                    draggable={compact && item.status === "ready"}
                    onDragStart={(event) =>
                      writeTransferStationItem(event.dataTransfer, item.id)
                    }
                  >
                    {!compact ? (
                      <input
                        type="checkbox"
                        aria-label={`选择 ${item.title}`}
                        checked={selected.includes(item.id)}
                        onChange={() => {}}
                        onClick={(event) => select(item.id, event)}
                      />
                    ) : null}
                    <button
                      className="library-title"
                      disabled={item.status !== "ready"}
                      onClick={(event) => void openPreview(item, event)}
                    >
                      <span className="library-type">
                        <FileText size={19} />
                        <small>{libraryType(item)}</small>
                      </span>
                      <span>
                        <strong>{item.title}</strong>
                        <small>
                          {sourceLabels[item.sourceKind]} ·{" "}
                          {new Date(item.createdAt).toLocaleDateString("zh-CN")}
                          {item.status === "preparing"
                            ? " · 准备中…"
                            : item.status === "failed"
                              ? " · 准备失败"
                              : previewLoading === item.id
                                ? " · 正在打开…"
                                : ""}
                        </small>
                      </span>
                    </button>
                    <div className="library-row-actions">
                      {item.status === "failed" && item.error?.retryable ? (
                        <button
                          disabled={busy || readOnly}
                          aria-label={`重试 ${item.title}`}
                          onClick={() =>
                            void run(() =>
                              library.binding.actions.retry(item.id),
                            )
                          }
                        >
                          <RotateCw size={15} />
                        </button>
                      ) : null}
                      {compact ? (
                        <button
                          className="library-add"
                          disabled={item.status !== "ready" || itemAdding}
                          aria-label={`${itemAdding ? "正在加入" : itemAdded ? "取消加入" : "加入对话"} ${item.title}`}
                          aria-pressed={itemAdded}
                          onClick={() => library.toggleReference(item.id)}
                        >
                          {itemAdding ? (
                            <CwSpinner size={15} />
                          ) : itemAdded ? (
                            <Check size={15} />
                          ) : (
                            <Plus size={15} />
                          )}
                          <span>
                            {itemAdding ? "加入中" : itemAdded ? "已加入" : "加入对话"}
                          </span>
                        </button>
                      ) : (
                        <>
                          <button
                            disabled={busy || readOnly}
                            className={
                              item.favoritedAt != null ? "is-favorite" : ""
                            }
                            aria-label={`${item.favoritedAt != null ? "取消收藏" : "收藏"} ${item.title}`}
                            aria-pressed={item.favoritedAt != null}
                            onClick={() =>
                              change(
                                [item.id],
                                item.favoritedAt != null
                                  ? "unfavorite"
                                  : "favorite",
                              )
                            }
                          >
                            <Star
                              size={16}
                              fill={
                                item.favoritedAt != null
                                  ? "currentColor"
                                  : "none"
                              }
                            />
                          </button>
                          {tab === "readlist" ? (
                            <button
                              disabled={busy || readOnly}
                              aria-label={`移出 Readlist ${item.title}`}
                              onClick={() =>
                                change([item.id], "removeReadlist")
                              }
                            >
                              <Trash2 size={15} />
                            </button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>
                );})}
              </>
            ) : (
              <div className="library-empty">
                <BookOpen size={30} />
                <strong>
                  {(library.binding.state.loadStatus === "loading" || (tab === "favorites" && collectionsStatus === "pending"))
                    ? "正在加载资料…"
                    : query || type || source || days
                      ? "没有符合条件的资料"
                      : tab === "readlist"
                        ? "Readlist 为空"
                        : "还没有收藏"}
                </strong>
                <p>
                  {query || type || source || days
                    ? "试试其他关键词，或清除筛选。"
                    : compact
                      ? "到其他板块右键保存资料。"
                      : "在研究仓库等板块右键资料，加入 Readlist 或收藏。"}
                </p>
                {query || type || source || days ? (
                  <button onClick={clearFilters}>清除筛选</button>
                ) : null}
              </div>
            )}
          </div>
          {!compact ? (
            <footer className="library-footer">
              {entries.length} 项资料
              <span>
                {tab === "readlist" ? "先收下，再慢慢整理" : "值得留下的资料"}
              </span>
            </footer>
          ) : null}
        </div>
        {preview ? (
          <LibraryPreview
            key={preview.item.id}
            preview={preview}
            renderFilePreview={library.renderFilePreview}
            onClose={closePreview}
            compact={compact}
          />
        ) : null}
      </div>
      <LibraryDeleteDialog
        open={pending !== null}
        busy={busy}
        deleteCount={deleteCount}
        keepCount={pending ? pending.ids.length - deleteCount : 0}
        failure={failure}
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (pending)
            void run(() => commit(pending.ids, pending.action, true));
        }}
      />
    </section>
  );
}
