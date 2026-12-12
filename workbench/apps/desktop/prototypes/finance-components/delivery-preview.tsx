// Explicit synthetic resources; real Timeline and delivery components, no account/model calls.
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { ConversationTimeline } from "../../src/features/conversation/ConversationTimeline";
import type { ArtifactResource, ThreadResource } from "../../src/local-backend/contracts";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "../../src/features/conversation/ConversationWorkspace.css";
import "./preview.css";

const files = ["客服工单SLA分析-已重算.xlsx", "客服工单分析简报.docx", "团队服务标准.pdf", "来源索引.json"];
const artifacts: ArtifactResource[] = files.map((name, i) => ({ id: `fixture-${i}`, name, size: [14545, 42912, 26315, 6080][i], digest: String(i).repeat(64), mimeType: "application/octet-stream", sourceRelativePath: name, materializedPath: `/synthetic/captured/${name}`, captureKind: "autoCreated", completionStatus: "complete", createdAt: 10, finalizedAt: 11, provenance: { threadId: "preview-thread", turnId: "preview-turn", quickstartId: null, configVersion: null, skillReleases: [] } }));
const thread: ThreadResource = { id: "preview-thread", name: null, preview: "", ephemeral: false, modelProvider: "catalyst", cwd: "/synthetic", turns: [{ id: "preview-turn", state: "completed", items: [
  { id: "user", kind: "userMessage", state: "completed", text: "汇总客服工单，分析 SLA 达标情况，并生成简报。" },
  ...Array.from({length: 9}, (_, i) => ({ id: `step-${i}`, kind: "agentMessage" as const, state: "completed" as const, text: `执行进度 ${i + 1}：读取与核对来源材料。` })),
  { id: "final", kind: "agentMessage", state: "completed", text: `统计已完成，整体 SLA 达标率 **94.46%**，低于 **95%** 的目标。\n\n- 新增 319 张，解决 307 张，SLA 达标 290 张。\n- 期末积压 25 张，按各渠道最后一天的库存加总。\n- 建议优先跟进 Email 渠道的响应时效。\n\n${files.map((name) => `[${name}](/synthetic/${name})`).join(" · ")}` },
] }] };

function Preview() {
  const [dark, setDark] = useState(false);
  const [action, setAction] = useState("尚未点击文件操作");
  document.documentElement.dataset.theme = dark ? "catalyst-dark" : "catalyst-light";
  return <main>
    <header className="preview-heading">通用交付文件与执行过程 · 生产组件 UI 检查
      <small>文件、大小与回复均为模拟数据；点击只记录动作，不读取或保存文件。</small>
      <button type="button" onClick={() => setDark(!dark)}>{dark ? "切换浅色" : "切换深色"}</button>
      <p role="status">{action}</p>
    </header>
    <ConversationTimeline artifacts={artifacts} thread={thread} surface="main" interactions={[]} onRespond={() => {}} onOpenFilePath={(path) => setAction(`预览：${path.split("/").at(-1)}`)} onDownloadArtifact={async (artifact) => setAction(`下载：${artifact.name}`)} />
  </main>;
}
createRoot(document.getElementById("root")!).render(<Preview />);
