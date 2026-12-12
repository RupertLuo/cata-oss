import { useState } from "react";
import { createRoot } from "react-dom/client";

import type { ThreadResource, TurnResource } from "../../../src/local-backend/contracts";
import { ConversationTimeline } from "../../../src/features/conversation/ConversationTimeline";
import { useConversationScroll } from "../../../src/features/conversation/useConversationScroll";
import { AuxiliaryContentPanel } from "../../../src/features/side-panel/AuxiliaryContentPanel";
import { ConversationWorkspaceLayout } from "../../../src/features/shell/ConversationWorkspaceLayout";
import "../../../src/styles/tokens.css";
import "../../../src/styles/base.css";
import "../../../src/styles/catalyst-skin.css";
import "../../../src/features/conversation/ConversationWorkspace.css";
import "../../../src/features/shell/MainConversationPane.css";
import "./conversation-timeline-fixture.css";

const LONG_SENTENCE = "虚拟列表必须由同一个控制器维护测量、锚点与滚动位置，流式内容增高时不能让相邻消息互相覆盖。";

function makeTurn(index: number): TurnResource {
  const agentMessage = {
    id: `agent-${index}`,
    kind: "agentMessage" as const,
    state: "completed" as const,
    text: `### 回复 ${index + 1}\n\n${LONG_SENTENCE.repeat((index % 4) + 1)}`,
  };
  return {
    id: `turn-${index}`,
    state: "completed",
    items: [
      {
        id: `user-${index}`,
        kind: "userMessage",
        state: "completed",
        text: `第 ${index + 1} 个用户问题：请检查聊天时间线布局。${index === 0 ? LONG_SENTENCE.repeat(12) : ""}`,
      },
      agentMessage,
      ...(index === 35 ? [{
        ...agentMessage,
        text: `### 重复标识的回复 ${index + 1}\n\n${LONG_SENTENCE.repeat(4)}`,
      }] : []),
    ],
  };
}

function makeThread(): ThreadResource {
  return {
    cwd: "D:/fixture",
    ephemeral: false,
    id: "layout-fixture-thread",
    modelProvider: "fixture",
    name: "时间线布局回归",
    preview: "时间线布局回归",
    turns: Array.from({
      length: new URLSearchParams(window.location.search).has("short") ? 1 : 36,
    }, (_, index) => makeTurn(index)),
  };
}

function Fixture() {
  const [thread, setThread] = useState(makeThread);
  const [revision, setRevision] = useState(0);
  const [auxiliaryOpen, setAuxiliaryOpen] = useState(false);
  const [conversationActive, setConversationActive] = useState(true);
  const scroll = useConversationScroll(thread.id);

  const streamLatest = () => {
    setRevision((current) => current + 1);
    setThread((current) => {
      const turns = current.turns.slice();
      const latest = turns.at(-1);
      if (!latest) return current;
      const items = latest.items.slice();
      const agentIndex = items.findLastIndex((item) => item.kind === "agentMessage");
      const agent = items[agentIndex];
      if (!agent) return current;
      items[agentIndex] = {
        ...agent,
        text: `${agent.text}\n\n${LONG_SENTENCE.repeat(3)}`,
      };
      turns[turns.length - 1] = { ...latest, items };
      return { ...current, turns };
    });
  };

  const appendTurn = () => {
    setRevision((current) => current + 1);
    setThread((current) => ({
      ...current,
      turns: [...current.turns, makeTurn(current.turns.length)],
    }));
  };

  return (
    <main className="timeline-layout-fixture">
      <header className="timeline-layout-controls">
        <button data-testid="stream-latest" onClick={streamLatest} type="button">
          流式增高最后回复
        </button>
        <button data-testid="append-turn" onClick={appendTurn} type="button">
          追加 turn
        </button>
        <output data-testid="revision">{revision}</output>
        <button onClick={() => setAuxiliaryOpen((open) => !open)} type="button">
          切换辅助面板
        </button>
        <button onClick={() => setConversationActive((active) => !active)} type="button">
          切换聊天可见性
        </button>
      </header>
      <div className="conversation-surface" hidden={!conversationActive}>
        <ConversationWorkspaceLayout
          auxiliary={auxiliaryOpen ? (
            <AuxiliaryContentPanel conversationId={null} mode="preview"
              onClose={() => setAuxiliaryOpen(false)} onModeChange={() => {}}
              preview={<div>合成预览</div>} />
          ) : null}
          explorer={null}
          main={
            <div className="conversation-viewport" data-testid="conversation-viewport" ref={scroll.viewportRef}>
              <ConversationTimeline
                historyStatus={{
                  activeTurnId: null,
                  failure: null,
                  loadingOlder: false,
                  nextCursor: "older-page",
                }}
                interactions={[]}
                onLoadOlderHistory={async () => {}}
                onRespond={async () => {}}
                surface="main"
                thread={thread}
                virtualScrollControllerRef={scroll.virtualScrollControllerRef}
                viewportRef={scroll.viewportRef}
              />
              <div data-testid="bottom-anchor" ref={scroll.bottomAnchorRef} />
            </div>
          }
        />
      </div>
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Fixture root is unavailable.");
createRoot(root).render(<Fixture />);
