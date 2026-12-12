import { useCallback, useLayoutEffect, useRef, useState } from "react";

import type { RssArticleResource } from "../../../local-backend/selected-channel/rss/contracts";
import type {
  RssChannelState,
} from "../../../state/selected-channel/rss/state";
import {
  availableSourceGroups,
  categoriesForSourceGroup,
} from "../../../state/selected-channel/rss/filters";
import type { RssChannelActions } from "../../../state/selected-channel/rss/binding";
import { RssArticleList } from "./RssArticleList";
import { RssCategoryTabs } from "./RssCategoryTabs";
import { RssEmbeddedReader } from "./RssEmbeddedReader";
import { RssSyncStatus } from "./RssSyncStatus";
import { RssSourceGroupFilter } from "./RssSourceGroupFilter";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import "./rss.css";
import { recordFailure, recordFailureHandler } from "../../../platform/error-diagnostics";

export function RssChannelPage({
  actions,
  active,
  channel,
  onRetry,
}: {
  actions: RssChannelActions;
  active: boolean;
  channel: RssChannelState;
  onRetry?: () => void;
}) {
  const [selectedArticle, setSelectedArticle] = useState<RssArticleResource | null>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const savedScrollTopRef = useRef(0);
  const filterRequestRef = useRef(0);
  const allFailures = [
    ["catalog", "行业信息目录加载失败", channel.catalogFailure] as const,
    ["articles", "行业信息文章加载失败，本地数据仍可查看", channel.articlesFailure] as const,
    ["sync", "行业信息同步状态加载失败", channel.syncStatusFailure] as const,
  ].filter((entry) => entry[2] !== null);
  const sharedUnavailable = allFailures
    .find(([, , failure]) => failure?.code === "rss_unavailable")?.[2] ?? null;
  const failures = allFailures.filter(([, , failure]) => failure?.code !== "rss_unavailable");

  useLayoutEffect(() => {
    if (selectedArticle === null && listScrollRef.current) {
      listScrollRef.current.scrollTop = savedScrollTopRef.current;
    }
  }, [selectedArticle]);

  const openArticle = useCallback((article: RssArticleResource) => {
    savedScrollTopRef.current = listScrollRef.current?.scrollTop ?? 0;
    setSelectedArticle(article);
  }, []);
  const changeCategory = useCallback(async (category: string | null) => {
    if (category === channel.category) return;
    const request = ++filterRequestRef.current;
    try {
      await actions.setCategory(category);
      if (request === filterRequestRef.current && listScrollRef.current) {
        savedScrollTopRef.current = 0;
        listScrollRef.current.scrollTop = 0;
      }
    } catch (error) {
      recordFailure("rss.category.change", error);
    }
  }, [actions.setCategory, channel.category]);
  const changeSourceGroup = useCallback(async (
    sourceGroup: typeof channel.sourceGroup,
  ) => {
    if (sourceGroup === channel.sourceGroup) return;
    const request = ++filterRequestRef.current;
    try {
      await actions.setSourceGroup(sourceGroup);
      if (request === filterRequestRef.current && listScrollRef.current) {
        savedScrollTopRef.current = 0;
        listScrollRef.current.scrollTop = 0;
      }
    } catch (error) {
      recordFailure("rss.source-group.change", error);
    }
  }, [actions.setSourceGroup, channel.sourceGroup]);
  const loadMore = useCallback(
    () => actions.loadMore(),
    [actions.loadMore],
  );
  const retry = onRetry ?? (() => void (async () => actions.load())()
    .catch(recordFailureHandler("rss.load")));

  return (
    <div aria-hidden={!active} className="rss-channel-page">
      {selectedArticle ? (
        <RssEmbeddedReader
          active={active}
          article={selectedArticle}
          onBack={() => setSelectedArticle(null)}
        />
      ) : (
        <div className="rss-channel-scroll" data-testid="rss-list-scroller" ref={listScrollRef}>
          <section aria-label="行业信息文章" className="rss-article-section">
            <div className="rss-filter-bar">
              <RssSourceGroupFilter
                available={availableSourceGroups(channel.catalog)}
                onChange={(sourceGroup) => void changeSourceGroup(sourceGroup)}
                value={channel.sourceGroup}
              />
              <span aria-hidden="true" className="rss-filter-separator" />
              <RssCategoryTabs
                categories={categoriesForSourceGroup(channel.catalog, channel.sourceGroup)}
                onChange={(category) => void changeCategory(category)}
                value={channel.category}
              />
            </div>
            <RssSyncStatus
              articleCount={channel.articles.length}
              loading={channel.catalogStatus === "loading" || channel.articlesStatus === "loading"}
              onRetry={retry}
              sources={channel.catalog?.sources ?? []}
              syncStatus={channel.syncStatus}
            />
            {sharedUnavailable ? (
              <ErrorNotice compact context="行业信息暂时不可用" failure={sharedUnavailable} />
            ) : null}
            {failures.map(([key, context, failure]) => (
              <ErrorNotice compact context={context} failure={failure!} key={key} />
            ))}
            {sharedUnavailable || failures.length > 0 ? (
              <button
                aria-label="重新加载行业信息"
                className="secondary-button compact"
                onClick={retry}
                type="button"
              >
                重新加载
              </button>
            ) : null}
            <RssArticleList
              articles={channel.articles}
              capped={channel.articlesCapped}
              category={channel.category}
              loading={channel.articlesStatus === "loading"}
              nextOffset={channel.nextOffset}
              onLoadMore={loadMore}
              onOpenArticle={openArticle}
              onReloadLatest={() => void (async () => actions.load())()
                .catch(recordFailureHandler("rss.reload-latest"))}
              scrollRootRef={listScrollRef}
              sourceGroup={channel.sourceGroup}
            />
          </section>
        </div>
      )}
    </div>
  );
}
