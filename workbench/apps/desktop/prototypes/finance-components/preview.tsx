import React from "react";
import { createRoot } from "react-dom/client";
import { ConversationItem } from "../../src/features/conversation/ConversationItem";
import { InteractionCard } from "../../src/features/conversation/InteractionCard";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "../../src/ui/components/actions/CatalystActions.css";
import "../../src/features/conversation/ConversationItem.css";
import "../../src/features/conversation/InteractionCard.css";
import "./preview.css";
const pptRequest = {
  id: "preview-request",
  threadId: "preview",
  turnId: "turn",
  itemId: "question",
  kind: "userInput" as const,
  expiresAtMs: Date.now() + 3600000,
  questions: [
    {
      id: "audience",
      header: "汇报用途",
      question: "这份演示文稿主要面向谁？",
      isOther: true,
      isSecret: false,
      options: [
        {
          label: "客户汇报（推荐）",
          description: "强调核心结论与数据来源，便于对外沟通。",
        },
        {
          label: "内部投研讨论",
          description: "保留估值假设、风险和详细推导。",
        },
        { label: "管理层汇报", description: "聚焦关键变化、影响与后续行动。" },
      ],
    },
    {
      id: "template",
      header: "模板偏好",
      question: "你希望采用什么样的版式？",
      isOther: true,
      isSecret: false,
      options: [
        { label: "简洁商务", description: "清晰的层级，适合正式汇报。" },
        { label: "数据研究", description: "为图表和来源说明留出更多空间。" },
      ],
    },
  ],
};
const writing = new URLSearchParams(location.search).get("topic") === "writing";
const request = writing
  ? {
      ...pptRequest,
      id: "writing-question",
      questions: [
        {
          id: "reader",
          header: "目标读者",
          question: "这篇文章主要写给谁看？",
          isOther: true,
          isSecret: false,
          options: [
            {
              label: "刚接触这个领域的读者",
              description: "先解释背景和术语，多用具体例子。",
            },
            {
              label: "有相关经验的读者",
              description: "减少基础解释，侧重方法和细节。",
            },
          ],
        },
        {
          id: "tone",
          header: "表达风格",
          question: "你希望文章采用什么语气？",
          isOther: true,
          isSecret: false,
          options: [
            { label: "轻松易读", description: "接近日常交流，句子简洁。" },
            { label: "正式严谨", description: "明确区分事实、观点和推断。" },
          ],
        },
      ],
    }
  : pptRequest;
function App() {
  return (
    <main>
      <header className="preview-heading">
        Cata · 通用 QA 生产组件预览{" "}
        <nav style={{ marginTop: 12, display: "flex", gap: 16 }}>
          <a href="?topic=writing">写作场景</a> ·{" "}
          <a href="./controls.html">数据源与交付模板</a>
          <a href="?topic=ppt">PPT 场景</a>
        </nav>
        <small>本地交互样例，未连接模型或 PPT 生成服务</small>
      </header>
      <div className="conversation-timeline is-main-chat">
        <ConversationItem
          surface="main"
          item={{
            id: "u",
            kind: "userMessage",
            state: "completed",
            text: writing
              ? "帮我写一篇介绍人工智能的文章。"
              : "把这份行业研究整理成一份演示文稿。",
          }}
        />
        <ConversationItem
          surface="main"
          item={{
            id: "a",
            kind: "agentMessage",
            state: "completed",
            text: writing
              ? "我会先确认文章的目标读者和表达风格，再组织内容。你也可以直接填写自己的要求。"
              : "我会先确认汇报对象和版式，再组织内容。\n\n### 内容安排\n\n从行业变化与核心结论开始，接着展示关键数据、估值假设和风险。每页围绕一个明确结论，图表附近保留来源说明。\n\n你可以选择下方的建议，也可以填写自己的要求。",
          }}
        />
        <InteractionCard
          interaction={request}
          onRespond={async (response) => {
            (window as any).__lastAnswer = response;
            await new Promise((r) => setTimeout(r, 350));
          }}
        />
      </div>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
