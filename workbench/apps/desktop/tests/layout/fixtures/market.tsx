// Synthetic UI-only fixture. No provider credential, network quote or Runtime turn.
import { createRoot } from "react-dom/client";
import { SelectedChannelPage } from "../../../src/features/selected-channel/SelectedChannelPage";
import "../../../src/features/selected-channel/selected-channel.css";
import "../../../src/features/selected-channel/selected-channel-titlebar.css";
import { MarketPage } from "../../../src/features/market/MarketPage";
import { sampleReportsBinding } from "../../../src/features/market/market-report.test-fixtures";
import type { HomeChannelActions } from "../../../src/features/selected-channel/home/binding";
import type {
  MarketBar,
  MarketSeries,
  MarketWatchlist,
} from "../../../src/local-backend/selected-channel/home/market";
import { sampleEvent } from "../../../src/features/home-feed/home-feed.test-fixtures";
import "../../../src/styles/tokens.css";
import "../../../src/styles/base.css";
import "../../../src/styles/catalyst-skin.css";
for (const el of [
  document.documentElement,
  document.body,
  document.getElementById("root")!,
]) {
  el.style.minWidth = "0";
  el.style.height = "100%";
  el.style.margin = "0";
}
const root = document.getElementById("root")!;
root.style.display = "flex";
root.style.flexDirection = "column";
let watch: MarketWatchlist = {
  revision: 1,
  symbols: [
    { code: "00700.HK", name: "腾讯控股" },
    { code: "600519.SH", name: "贵州茅台" },
    { code: "300750.SZ", name: "宁德时代" },
    { code: "01810.HK", name: "小米集团" },
  ],
};
const bars: MarketBar[] = Array.from({ length: 90 }, (_, i) => {
  const day = new Date(Date.UTC(2026, 4, 1 + i));
  const open = 430 + i * 0.55 + Math.sin(i * 0.7) * 5,
    close = open + Math.cos(i * 0.9) * 5;
  return {
    time: day.toISOString().slice(0, 10).replaceAll("-", ""),
    open,
    close,
    high: Math.max(open, close) + 4,
    low: Math.min(open, close) - 3,
    volume: 500000 + i * 10000,
    amount: 230000000 + i * 100000,
  };
});
const noop = async () => {};
const actions: HomeChannelActions = {
  load: noop,
  start: async () => {
    throw Error("fixture only");
  },
  select: noop,
  startTurn: async () => {
    throw Error("fixture only");
  },
  startSideConversation: async () => {
    throw Error("fixture only");
  },
  startSideTurn: async () => {
    throw Error("fixture only");
  },
  guideTurn: noop,
  rerun: async () => {
    throw Error("fixture only");
  },
  rename: noop,
  delete: noop,
  newDraft: noop,
  marketSearch: async query => [
    { code: "00700.HK", name: "腾讯控股" },
    { code: "01698.HK", name: "腾讯音乐-SW" },
  ].filter(s => s.name.includes(query) || s.code.includes(query)),
  marketWatchlist: async (update) => {
    if (update) watch = { ...update, revision: watch.revision + 1 };
    return watch;
  },
  marketSeries: async (code, interval): Promise<MarketSeries> => ({
    code,
    interval,
    currency: code.endsWith(".HK") ? "HKD" : "CNY",
    fetchedAt: 1,
    source: "模拟数据 · 布局验收",
    bars:
      interval === "day"
        ? bars
        : bars
            .slice(-60)
            .map((b, i) => ({
              ...b,
              time: `2026-09-11 ${i < 30 ? "09" : "10"}:${String((30 + i) % 60).padStart(2, "0")}:00`,
            })),
  }),
  readFeed: async () => ({
    revision: 1,
    status: "ready",
    failure: null,
    updatedAtMs: 1,
    sourceWarnings: [],
    flash: { items: [], updatedAtMs: null, failure: null },
    events: [
      {
        ...sampleEvent(),
        title: "腾讯控股：关注资本开支与业务投入节奏",
        summary: "模拟资讯，用于验证关联报道的阅读密度，不代表真实市场事件。",
      },
      {
        ...sampleEvent(),
        id: "sample-two",
        title: "腾讯业务观察：从投入到回报的时间差",
        summary: "模拟资讯，用于测试信息流如何与自选股衔接。",
      },
    ],
  }),
};
createRoot(root).render(
  <>
    <SelectedChannelPage activeTab="market" onTabChange={() => {}} tabs={[{id:"home",label:"为你推荐"},{id:"market",label:"看盘",badge:"Beta"},{id:"favorites",label:"已收藏"},{id:"library",label:"Readlist"}]}>
    <MarketPage
      actions={actions}
      brokerReports={sampleReportsBinding()}
      active
      readOnly={false}
      onResearch={async () => {
        document.title = "研究入口已触发（未调用 AI）";
      }}
    />
    </SelectedChannelPage>
  </>,
);
