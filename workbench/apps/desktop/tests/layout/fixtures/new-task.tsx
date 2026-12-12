// UI-only fixture with in-memory draft and actions. Never starts Core or Runtime.
import { createRoot } from "react-dom/client";
import { ConversationWorkspace } from "../../../src/features/conversation/ConversationWorkspace";
import { NewTaskWelcome } from "../../../src/features/conversation/NewTaskWelcome";
import "../../../src/styles/tokens.css";
import "../../../src/styles/base.css";
import "../../../src/styles/catalyst-skin.css";
const model = {
  modelId: "example",
  modelProvider: "catalyst" as const,
  displayName: "Cata",
  providerId: "example",
  providerDisplayName: "Cata",
};
for (const element of [
  document.documentElement,
  document.body,
  document.getElementById("root")!,
])
  element.style.minWidth = "0";
if (new URLSearchParams(location.search).has("dark"))
  document.documentElement.dataset.theme = "catalyst-dark";
createRoot(document.getElementById("root")!).render(
  <main
    style={{
      display: "flex",
      height: "100vh",
      background: "var(--cw-canvas)",
      color: "var(--cw-text)",
    }}
  >
    <aside
      style={{
        width: 220,
        flexShrink: 0,
        padding: "32px 22px",
        background: "var(--cw-rail)",
        borderRight: "1px solid var(--cw-border)",
      }}
    >
      <strong style={{ fontSize: 20 }}>Cata</strong>
      <p style={{ marginTop: 32 }}>＋ 新建任务</p>
      <p>⌂ 首页</p>
      <p>研报仓库</p>
      <p>会议纪要</p>
      <p>快速启动</p>
    </aside>
    <div
      style={{ display: "flex", flexDirection: "column", flex: 1, minWidth: 0 }}
    >
      <div
        style={{
          height: 52,
          flexShrink: 0,
          borderBottom: "1px solid var(--cw-border)",
          padding: "16px 24px",
          fontSize: 13,
        }}
      >
        新建任务
      </div>
      <ConversationWorkspace
        active
        capabilities={[]}
        disabled={false}
        interactions={[]}
        models={[model]}
        selectedModelId="example"
        permissionMode="ask"
        threads={{}}
        actions={{
          onInterrupt: () => {},
          onRespond: async () => {},
          onSend: async () => {},
          onPrewarm: async () => {},
        }}
        renderWelcome={(injectDraft) => (
          <NewTaskWelcome
            contextCount={0}
            projectName={null}
            onMeeting={() => {}}
            onStarter={(starter) =>
              starter.id !== "slides" &&
              injectDraft({
                prompt: starter.prompt,
                attachments: [],
                skills: [],
              })
            }
          />
        )}
      />
    </div>
  </main>,
);
