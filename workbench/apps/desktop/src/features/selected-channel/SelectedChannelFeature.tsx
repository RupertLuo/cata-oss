import type { FeedEvent } from "../../local-backend/selected-channel/home/feed";
// Boundary: Workbench Renderer selected-channel feature; binds channel resources to presentation.

import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import type { SelectedChannelFeatureBinding } from "../../state/selected-channel/binding";
import { FollowedCompaniesPage } from "./followed-companies/FollowedCompaniesPage";
import type { ConversationSendInput } from "../conversation/binding";
import type { SelectedChannelConversationBinding } from "../../state/selected-channel/home/binding";
import {
  SELECTED_CHANNEL_TAB_IDS,
  SelectedChannelPage,
  type SelectedChannelTab,
  type SelectedChannelTabItem,
} from "./SelectedChannelPage";
import { RssChannelPage } from "./rss/RssChannelPage";
import { WechatChannelPage } from "./wechat/WechatChannelPage";
import "./selected-channel.css";
import "./selected-channel-titlebar.css";
import { HomeFeedPage } from "../home-feed/HomeFeedPage";
import { researchPrompt, readingPrompt } from "../home-feed/feed-model";
import { buildFeedConversationRequest, feedConversationModel } from "../home-feed/feed-conversation";
import type { TodoCommands } from "../todos/useTodoResource";
import type { ResearchRepositoryFeatureBinding } from "../research-repository/binding";
import { LibraryView } from "../library/LibraryView";
import { recordFailureHandler } from "../../platform/error-diagnostics";

import { FeedSourceReader } from "../home-feed/FeedSourceReader";
import { permissionModeFromSettings } from "../../local-backend/permission-modes";
import { defaultReasoningEffortForModel } from "../model-selection/product-models";
import { recordProductTelemetry } from "../../platform/product-telemetry";
const FinancingPage = lazy(() => import("../financing/FinancingPage").then(module => ({ default: module.FinancingPage })));
const MarketPage = lazy(() => import("../market/MarketPage").then(module => ({ default: module.MarketPage })));

const SELECTED_CHANNEL_TABS: readonly SelectedChannelTabItem[] = [
  { id: "home", label: "为你推荐" },
  { id: "market", label: "看盘", badge: "Beta" },
  { id: "financing", label: "融资事件" },
  { id: "favorites", label: "已收藏" },
  { id: "library", label: "Readlist" },
];

export type { SelectedChannelFeatureBinding } from "../../state/selected-channel/binding";

export interface SelectedChannelFeatureProps {
  researchRepository?: ResearchRepositoryFeatureBinding;
  active?: boolean;
  installFrozen?: boolean;
  recoveryRevision?: number;
  binding: SelectedChannelFeatureBinding;
  conversation: SelectedChannelConversationBinding;
  titlebarLeading?: ReactNode;
  initialTab?: SelectedChannelTab;
  navigationRevision?: number;
  onStartConversation?: (input: ConversationSendInput) => Promise<void>;
  todos?: TodoCommands;
  onTodoCountChange?: (count: number) => void;
}

export function SelectedChannelFeature({
  researchRepository,
  active = true,
  installFrozen = false,
  binding,
  conversation,
  titlebarLeading,
  initialTab = "home",
  navigationRevision = 0,
  onStartConversation,
  todos,
  onTodoCountChange = ignoreTodoCount,
}: SelectedChannelFeatureProps) {
  const [activeTab, setActiveTab] = useState<SelectedChannelTab>(initialTab);
  const [mountedTabs, setMountedTabs] = useState<Record<SelectedChannelTab, boolean>>({
    financing: initialTab === "financing", market: false, home: true, favorites: false, library: initialTab === "library",
    wechat: initialTab === "wechat",
    followedCompanies: false,
    rss: false,
  });
  const followedCompaniesActions = binding.followedCompanies.actions;
  const rssActions = binding.rss.actions;
  const wechatActions = binding.wechat.actions;
  const loadedTabs = useRef(new Set<string>());
  const loadTab = useCallback((tab: SelectedChannelTab) => {
    const loadKey = `${binding.authorityKey}:${tab}`;
    loadedTabs.current.add(loadKey);
    const load = {
      followedCompanies: followedCompaniesActions.load,
      home: async () => {},
      market: async () => {},
      financing: async () => {},
      favorites: async () => {},
      library: async () => {},
      rss: rssActions.load,
      wechat: wechatActions.load,
    }[tab];
    return (async () => load())().catch((error: unknown) => {
      loadedTabs.current.delete(loadKey);
      throw error;
    });
  }, [binding.authorityKey, followedCompaniesActions, rssActions, wechatActions]);
  useEffect(() => {
    if (!active) return;
    if (loadedTabs.current.has(`${binding.authorityKey}:${activeTab}`)) return;
    void loadTab(activeTab).catch(recordFailureHandler("selected-channel.tab.load"));
  }, [active, activeTab, binding.authorityKey, loadTab]);
  const activateTab = (tab: SelectedChannelTab) => {
    setMountedTabs((current) => current[tab] ? current : { ...current, [tab]: true });
    setActiveTab(tab);
  };
  useEffect(() => {
    setActiveTab(initialTab);
    setMountedTabs(current => ({ ...current, [initialTab]: true }));
  }, [initialTab, navigationRevision]);
  const startResearch = async (prompt: string) => {
    const model = conversation.models.find(
      candidate => candidate.modelId === conversation.selectedModelId,
    );
    if (!model) {
      throw Object.assign(new Error("Research model is unavailable."), {
        code: "model_unavailable",
      });
    }
    if (!onStartConversation) throw new Error("对话服务暂不可用，请重试。");
    await onStartConversation({
      prompt,
      modelId: model.modelId,
      reasoningEffort: defaultReasoningEffortForModel(model),
      permissionMode: permissionModeFromSettings(conversation.settings?.permissions),
      skills: [],
      attachments: [],
    });
  };
  const tabs = SELECTED_CHANNEL_TABS.map((tab) => ({
    ...tab,
    notice: tab.id === "followedCompanies"
      && binding.followedCompanies.state.updateStatus.status === "waitingForUser",
  }));
  const [savedEvent, setSavedEvent] = useState<{ owner: string; event: FeedEvent } | null>(null);
  const aiUnavailable = feedConversationModel(conversation) ? undefined : "当前账号的速读与研究暂不可用，请检查模型服务。";
  const startFeedConversation = async (prompt: string) => {
    if (!onStartConversation) throw new Error("对话服务暂不可用，请重试。");
    const startedAt = Date.now();
    const eventId = `card-conversation:feed:${crypto.randomUUID()}`;
    try {
      const request = buildFeedConversationRequest(prompt, conversation);
      await onStartConversation(request);
      recordProductTelemetry({ eventId, module: "card_conversation", action: "context_submitted", success: true, durationMs: Date.now() - startedAt });
    } catch (error) {
      recordProductTelemetry({ eventId, module: "card_conversation", action: "context_submission_failed", success: false, durationMs: Date.now() - startedAt, errorCode: "submission_failed" });
      throw error;
    }
  };
  const wechatActive = activeTab === "wechat";
  const wechatIds = SELECTED_CHANNEL_TAB_IDS.wechat;
  const followedCompaniesIds = SELECTED_CHANNEL_TAB_IDS.followedCompanies;
  const rssIds = SELECTED_CHANNEL_TAB_IDS.rss;
  return (
    <SelectedChannelPage
      activeTab={activeTab}
      onTabChange={activateTab}
      tabs={tabs}
      titlebarLeading={titlebarLeading}
    >
      <CatalystTabs.List hidden={activeTab === "financing" || activeTab === "market" || activeTab === "home" || activeTab === "favorites" || activeTab === "library"} className="home-source-management" aria-label="信息源" activateOnFocus>
        {([ ["wechat", "微信公众号"], ["followedCompanies", "关注企业"], ["rss", "行业信息"] ] as const).map(([id, label]) => <CatalystTabs.Tab value={id} id={SELECTED_CHANNEL_TAB_IDS[id].tab} aria-controls={SELECTED_CHANNEL_TAB_IDS[id].panel} key={id}>{label}{id === "followedCompanies" && binding.followedCompanies.state.updateStatus.status === "waitingForUser" ? <span aria-hidden="true" className="selected-channel-tab-notice" /> : null}</CatalystTabs.Tab>)}
      </CatalystTabs.List>
      <CatalystTabs.Panel className="selected-channel-tabpanel" keepMounted value="home" id={SELECTED_CHANNEL_TAB_IDS.home.panel} aria-labelledby={SELECTED_CHANNEL_TAB_IDS.home.tab}>
        <HomeFeedPage key={binding.authorityKey} active={active && activeTab === "home"} binding={binding} readOnly={installFrozen} todos={todos} onTodoCountChange={onTodoCountChange} onSources={activateTab} aiUnavailable={aiUnavailable} onRead={source => startFeedConversation(readingPrompt(source))} onResearch={event => startFeedConversation(researchPrompt(event))} />
      </CatalystTabs.Panel>
      {mountedTabs.financing ? <CatalystTabs.Panel className="selected-channel-tabpanel" keepMounted value="financing" id={SELECTED_CHANNEL_TAB_IDS.financing.panel} aria-labelledby={SELECTED_CHANNEL_TAB_IDS.financing.tab}>
        <Suspense fallback={<p role="status">正在打开融资事件…</p>}><FinancingPage key={binding.authorityKey} active={active && activeTab === "financing"} readOnly={installFrozen} query={binding.home.actions.financing} onResearch={startResearch} /></Suspense>
      </CatalystTabs.Panel> : null}
      {mountedTabs.market ? <CatalystTabs.Panel className="selected-channel-tabpanel" keepMounted value="market" id={SELECTED_CHANNEL_TAB_IDS.market.panel} aria-labelledby={SELECTED_CHANNEL_TAB_IDS.market.tab}>
        <Suspense fallback={<p role="status">正在打开看盘…</p>}><MarketPage key={`${binding.authorityKey}:${researchRepository?.authorityKey ?? ""}`} active={active && activeTab === "market"} readOnly={installFrozen} actions={binding.home.actions} brokerReports={researchRepository?.brokerReports} renderSource={(source, active, onBack) => <FeedSourceReader source={source} active={active} onBack={onBack} />} onResearch={startResearch} /></Suspense>
      </CatalystTabs.Panel> : null}
      {activeTab === "favorites" ? <CatalystTabs.Panel className="selected-channel-tabpanel" value="favorites" id={SELECTED_CHANNEL_TAB_IDS.favorites.panel} aria-labelledby={SELECTED_CHANNEL_TAB_IDS.favorites.tab}><div className="home-favorites-workspace">{savedEvent?.owner === binding.authorityKey ? <HomeFeedPage key={binding.authorityKey} savedView initialEvent={savedEvent.event} onBackToLibrary={() => setSavedEvent(null)} active={active} binding={binding} readOnly={installFrozen} todos={todos} onTodoCountChange={onTodoCountChange} onSources={activateTab} aiUnavailable={aiUnavailable} onRead={source => startFeedConversation(readingPrompt(source))} onResearch={event => startFeedConversation(researchPrompt(event))} /> : <LibraryView embedded readOnly={installFrozen} initialTab="favorites" onOpenCollection={event => setSavedEvent({ owner: binding.authorityKey, event })} />}</div></CatalystTabs.Panel> : null}
      {activeTab === "library" ? <CatalystTabs.Panel className="selected-channel-tabpanel" value="library" id={SELECTED_CHANNEL_TAB_IDS.library.panel} aria-labelledby={SELECTED_CHANNEL_TAB_IDS.library.tab}><LibraryView embedded readOnly={installFrozen} initialTab="readlist" /></CatalystTabs.Panel> : null}
      {mountedTabs.wechat ? (
        <CatalystTabs.Panel
          aria-labelledby={wechatIds.tab}
          className="selected-channel-tabpanel"
          id={wechatIds.panel}
          keepMounted
          value="wechat"
        >
          <WechatChannelPage
            active={active && wechatActive}
            actions={binding.wechat.actions}
            channel={binding.wechat.state}
            key={binding.authorityKey}
            onRetry={() => void loadTab("wechat").catch(recordFailureHandler("selected-channel.wechat.load"))}
          />
        </CatalystTabs.Panel>
      ) : null}
      {mountedTabs.followedCompanies ? (
        <CatalystTabs.Panel
          aria-labelledby={followedCompaniesIds.tab}
          className="selected-channel-tabpanel"
          data-testid="followed-companies-page"
          id={followedCompaniesIds.panel}
          keepMounted
          value="followedCompanies"
        >
          <FollowedCompaniesPage
            active={active && activeTab === "followedCompanies"}
            actions={binding.followedCompanies.actions}
            channel={binding.followedCompanies.state}
            key={binding.authorityKey}
            onRetry={() => void loadTab("followedCompanies").catch(recordFailureHandler("selected-channel.followed-companies.load"))}
          />
        </CatalystTabs.Panel>
      ) : null}
      {mountedTabs.rss ? (
        <CatalystTabs.Panel
          aria-labelledby={rssIds.tab}
          className="selected-channel-tabpanel"
          id={rssIds.panel}
          keepMounted
          value="rss"
        >
          <RssChannelPage
            actions={binding.rss.actions}
            active={active && activeTab === "rss"}
            channel={binding.rss.state}
            key={binding.authorityKey}
            onRetry={() => void loadTab("rss").catch(recordFailureHandler("selected-channel.rss.load"))}
          />
        </CatalystTabs.Panel>
      ) : null}
    </SelectedChannelPage>
  );
}

function ignoreTodoCount(_count: number): void {}
