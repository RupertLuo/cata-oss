// UI-only fixture: no Core, Runtime, accounts, persisted drafts or external feed requests.
import { useState, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  CardConversationProvider,
  useCardConversationDrop,
} from "../../../src/features/card-conversation/CardConversationContext";
import { FeedCard } from "../../../src/features/home-feed/FeedCard";
import { sampleEvent } from "../../../src/features/home-feed/home-feed.test-fixtures";
import type { ThreadResource } from "../../../src/local-backend/contracts";
import "../../../src/styles/tokens.css";
import "../../../src/styles/base.css";
import "../../../src/styles/catalyst-skin.css";
import "../../../src/ui/overlay/overlay.css";
import "../../../src/features/home-feed/home-feed.css";
import "../../../src/features/home-feed/home-stories.css";
for (const element of [
  document.documentElement,
  document.body,
  document.getElementById("root")!,
])
  element.style.minWidth = "0";
const threads: ThreadResource[] = Array.from({ length: 12 }, (_, index) => ({
  id: `thread-${index}`,
  name: `产业链研究 ${index + 1}：核对订单、收入与实际交付进度`,
  preview: "",
  ephemeral: false,
  modelProvider: "fixture",
  cwd: "/fixture",
  turns: [],
  recencyAt: Date.now() - index * 600_000,
}));
function Target({ id, children }: { id: string | null; children: string }) {
  return (
    <button className="home-button" {...useCardConversationDrop(id)}>
      {children}
    </button>
  );
}
function Fixture() {
  const [result, setResult] = useState("");
  const [RefreshedCard, setRefreshedCard] = useState<ComponentType | null>(
    null,
  );
  const reloadCardModule = async () => {
    // Re-evaluate the consumer module while the existing Provider remains mounted,
    // as can happen across independently refreshed lazy feature boundaries.
    const path = `/src/features/card-conversation/CardConversationContext.tsx?context-regression=${Date.now()}`;
    const module: typeof import("../../../src/features/card-conversation/CardConversationContext") =
      await import(/* @vite-ignore */ path);
    setRefreshedCard(
      () =>
        function RefreshedCard() {
          const props = module.useConversationCard();
          return (
            <article
              data-testid="refreshed-card"
              {...props(() => ({
                title: "热更新卡片",
                text: "热更新后的引用资料",
              }))}
            >
              热更新卡片
            </article>
          );
        },
    );
  };
  return (
    <CardConversationProvider
      threads={threads}
      disabled={false}
      onSend={(content, id) => setResult(`${id ?? "new"}：${content.title}`)}
    >
      <main style={{ padding: 28, maxWidth: 960, margin: "auto" }}>
        <p style={{ marginBottom: 20, color: "var(--cw-text-muted)" }}>
          卡片对话交互 · 模拟资料
        </p>
        <nav style={{ display: "flex", gap: 12, marginBottom: 24 }}>
          <Target id={null}>新建对话</Target>
          <Target id="thread-0">已有对话</Target>
        </nav>
        <div style={{ maxWidth: 540 }}>
          <FeedCard
            event={sampleEvent()}
            featured
            variant="lead"
            saved={false}
            saving={false}
            onSave={() => {}}
            onOpen={() => {}}
          />
        </div>
        <button onClick={() => void reloadCardModule()}>
          模拟卡片模块热更新
        </button>
        {RefreshedCard && <RefreshedCard />}
        <output data-testid="result">{result}</output>
      </main>
    </CardConversationProvider>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
