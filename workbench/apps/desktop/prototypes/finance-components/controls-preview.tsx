import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { TaskDataSourcePicker } from "../../src/features/data-sources/TaskDataSourcePicker";
import { DeliveryTemplatePicker } from "../../src/features/delivery-templates/DeliveryTemplatePicker";
import { defaultDataSources } from "../../src/local-backend/contracts/data-sources";
import type { PptProTemplate } from "../../src/local-backend/ppt-pro/contracts";
import darkPreviewUrl from "../../../../crates/ppt-pro/assets/builtin-dark-finance-v1.png?url";
import darkTemplateUrl from "../../../../crates/ppt-pro/assets/builtin-dark-finance-v1.pptx?url";
import lightPreviewUrl from "../../../../crates/ppt-pro/assets/builtin-white-light-v1.png?url";
import lightTemplateUrl from "../../../../crates/ppt-pro/assets/builtin-white-light-v1.pptx?url";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
document.body.style.minWidth = "0";
document.documentElement.style.minWidth = "0";
// This is a component-width fixture; the desktop app retains its 760px minimum.
document.getElementById("root")!.style.minWidth = "0";
const stored = new Map();
const actions = {
  readTaskDataSources: async (id) =>
    stored.get(id) || { revision: 0, selection: defaultDataSources() },
  writeTaskDataSources: async (id, revision, selection) => {
    const value = { revision: revision + 1, selection };
    stored.set(id, value);
    return value;
  },
};
// Only the catalog adapter is simulated. These preview pixels and version digests
// come from the repository's real built-in PPTX assets; no account data is read.
const templateFixtures = [
  {
    id: "preview-dark",
    displayName: "深色金融模板",
    previewUrl: darkPreviewUrl,
    templateUrl: darkTemplateUrl,
  },
  {
    id: "preview-light",
    displayName: "浅色简报模板",
    previewUrl: lightPreviewUrl,
    templateUrl: lightTemplateUrl,
  },
];
let templates: Promise<PptProTemplate[]> | undefined;
const previews = new Map<string, Promise<Blob>>();
const catalog = {
  listPptTemplates() {
    templates ??= Promise.all(
      templateFixtures.map(async (fixture): Promise<PptProTemplate> => {
        const response = await fetch(fixture.templateUrl);
        if (!response.ok) throw new Error("Template fixture unavailable");
        const bytes = await response.arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return {
          id: fixture.id,
          kind: "builtin",
          displayName: fixture.displayName,
          sourceSha256: Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join(""),
          sizeBytes: bytes.byteLength,
          status: "ready",
          availableRoles: ["cover", "body"],
        };
      }),
    ).then((ready) => [
      ...ready,
      {
        ...ready[0],
        id: "preview-compiling",
        kind: "personal",
        displayName: "模板解析中（模拟）",
        status: "compiling",
        availableRoles: [],
      },
    ]);
    return templates;
  },
  loadPptTemplatePreview(templateId: string): Promise<Blob> {
    const fixture = templateFixtures.find((item) => item.id === templateId);
    if (!fixture) return Promise.reject(new Error("No ready preview fixture"));
    if (!previews.has(templateId))
      previews.set(
        templateId,
        (async () => {
          const response = await fetch(fixture.previewUrl);
          if (!response.ok)
            throw new Error("Template preview fixture unavailable");
          const png = await response.blob();
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = reject;
            reader.readAsDataURL(png);
          });
          // The production preview transport returns SVG. Embed the actual local PNG
          // so this fixture exercises the same Blob thumbnail component and lifecycle.
          return new Blob(
            [
              `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540"><image href="${dataUrl}" width="960" height="540" preserveAspectRatio="xMidYMid meet"/></svg>`,
            ],
            { type: "image/svg+xml" },
          );
        })(),
      );
    return previews.get(templateId)!;
  },
};
const servers = [
  {
    name: "ResearchLibrary",
    enabled: true,
    authStatus: "oauth",
    toolNames: ["search"],
  },
  {
    name: "ClientData",
    enabled: true,
    authStatus: "notLoggedIn",
    toolNames: [],
  },
];
function App() {
  const [selection, setSelection] = useState(defaultDataSources),
    [busy, setBusy] = useState(false),
    [choice, setChoice] = useState(null),
    [thread, setThread] = useState("research");
  return (
    <main
      style={{
        fontFamily: "var(--cw-font-sans)",
        background: "var(--cw-canvas)",
        color: "var(--cw-text)",
        minHeight: "100vh",
        padding: "24px",
        boxSizing: "border-box",
      }}
    >
      <div style={{ maxWidth: 768, margin: "auto" }}>
        <nav style={{ display: "flex", gap: 12 }}>
          <button
            onClick={() =>
              (document.documentElement.dataset.theme =
                document.documentElement.dataset.theme === "catalyst-dark"
                  ? "catalyst"
                  : "catalyst-dark")
            }
          >
            切换主题
          </button>
          <button
            onClick={() =>
              setThread(thread === "research" ? "writing" : "research")
            }
          >
            切换任务
          </button>
        </nav>
        <p style={{ margin: "32px 0", fontSize: 14, lineHeight: 1.8 }}>
          已整理当前研究结论。你可以为这项任务限定数据源，并选择交付模板。
        </p>
        <p style={{ fontSize: 12, color: "var(--cw-text-muted)" }}>
          本地组件测试 · 模拟目录、保存与文件选择；缩略图来自仓库内置模板
        </p>
        <div
          style={{
            marginTop: 390,
            border: "1px solid var(--cw-border-strong)",
            borderRadius: 16,
            padding: 14,
          }}
        >
          {choice ? (
            <p
              style={{
                fontSize: 12,
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                lineHeight: 1.6,
              }}
            >
              {choice.instruction}
            </p>
          ) : null}
          <textarea
            aria-label="对话草稿"
            placeholder="描述你想完成的任务"
            style={{
              width: "100%",
              border: 0,
              background: "transparent",
              color: "inherit",
              resize: "none",
            }}
          />
          <div style={{ display: "flex", gap: 8 }}>
            <TaskDataSourcePicker
              key={thread}
              threadId={thread}
              actions={actions}
              servers={servers as any}
              draftSelection={selection}
              onDraftChange={setSelection}
              onBusyChange={setBusy}
            />
            <DeliveryTemplatePicker
              catalog={catalog}
              disabled={busy}
              pickFiles={async () => [
                {
                  name: "简报模板.docx",
                  path: "/staging/简报模板.docx",
                  kind: "file",
                },
              ]}
              onSelect={setChoice}
            />
          </div>
        </div>
      </div>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
