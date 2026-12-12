import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { FlashCarousel } from "../../../src/features/home-feed/FlashCarousel";
import { FeedMediaScrollAnchor } from "../../../src/features/home-feed/FeedMediaScrollAnchor";
import { FeedCard } from "../../../src/features/home-feed/FeedCard";
import { FeedDetail } from "../../../src/features/home-feed/FeedDetail";
import { sampleEvent } from "../../../src/features/home-feed/home-feed.test-fixtures";
import type { FeedEvent } from "../../../src/features/home-feed/feed-model";
import "../../../src/styles/tokens.css";
import "../../../src/styles/base.css";
import "../../../src/styles/catalyst-skin.css";
import "../../../src/features/home-feed/home-feed.css";
import "../../../src/features/home-feed/feed-detail.css";

for (const element of [document.documentElement, document.body, document.getElementById("root")!]) element.style.minWidth = "0";
const titles = ["从算力投入到实际交付：芯片产业链的新一轮观察", "机器人走进工厂：从技术演示到生产节拍", "储能建设提速，项目回报需要哪些条件？", "AI 应用如何穿过试点，进入日常工作", "城市更新：从政策方向到项目进展"];
const events = titles.map((title, i): FeedEvent => ({
  ...sampleEvent(), id: `fixture-${i}`, title, category: ["半导体", "智能制造", "新能源", "人工智能", "产业观察"][i],
  heat: [94, 64, 79, 59, 54][i], analysis: i === 0 ? sampleEvent().analysis : null,
  summary: i ? "这是布局验证使用的模拟内容，用于观察卡片的信息密度、标题换行和配图比例。" : null,
}));
function Fixture() {
  const [detail, setDetail] = useState<FeedEvent | null>(() => new URLSearchParams(location.search).has("detail") ? events[Number(new URLSearchParams(location.search).get("detail")) || 0] : null);
  const [saved, setSaved] = useState(false);
  return <main className={`home-feed${detail ? " is-detail" : ""}`} style={{ minHeight: "100vh" }}>
    <p className="home-muted" style={{ marginBottom: 20 }}>CATALYST / 首页 · 布局测试样例，非实时新闻</p>
    {detail ? <FeedDetail event={detail} saved={saved} busy={false} onBack={() => setDetail(null)} onSave={() => setSaved(!saved)} onTodo={() => {}} onResearch={() => {}} onRead={() => {}} /> : <>
      <header className="home-welcome"><div><p>为你推荐</p><h1>你的关注，正在发生。</h1><span>连接信息，聚合事件，提炼值得关注的变化。</span></div></header>
      <div className="home-feed-columns"><section className="home-feed-main"><div className="home-event-grid">{events.map((event, i) => <FeedCard event={event} key={event.id} featured={i === 0} saved={saved} saving={false} onOpen={() => setDetail(event)} onSave={() => setSaved(!saved)} />)}</div></section>
        <aside className="home-feed-right"><section className="home-todos"><h2>待办</h2><p className="home-muted" style={{ marginTop: 14 }}>核对重点公司的季度披露</p><p className="home-muted" style={{ marginTop: 14 }}>整理产业链研究材料</p></section><FlashCarousel active flash={{ items: [{ ...sampleEvent().sources[0], kind: "flash", sourceName: "新浪财经（样例）", title: "快讯布局样例", summary: "布局样例：观察产业政策、公司公告与市场动态。此文字只用于验证轮播与阅读体验，不是实时新闻。" }], updatedAtMs: Date.now(), failure: null }} /></aside>
      </div>
    </>}
  </main>;
}
function MediaFixture() {
  const root = useRef<HTMLElement>(null);
  const [photos, setPhotos] = useState(false);
  const cards = Array.from({ length: 24 }, (_, i) => ({ ...events[i % events.length], id: `media-${i}`,
    sources: events[i % events.length].sources.map(source => ({ ...source, imageUrl: photos ? "https://news.example/cover.svg" : null })),
  }));
  return <main style={{ padding: 24 }}>
    <button onClick={() => setPhotos(true)}>模拟后台补图</button>
    <FeedMediaScrollAnchor root={root} mediaKey={String(photos)} layoutKey="fixture">
      <section ref={root} className="home-feed-main" aria-label="配图测试信息流" style={{ height: 650, overflowY: "auto", marginTop: 16 }}>
        <div className="home-event-grid">{cards.map(event => <FeedCard key={event.id} event={event} featured={false} saved={false} saving={false} onOpen={() => {}} onSave={() => {}} />)}</div>
      </section>
    </FeedMediaScrollAnchor>
  </main>;
}
if (new URLSearchParams(location.search).has("media")) {
  void import("../../../src/features/home-feed/home-stories.css").then(() => createRoot(document.getElementById("root")!).render(<MediaFixture />));
} else createRoot(document.getElementById("root")!).render(<Fixture />);
