import { useState } from "react";
import { createRoot } from "react-dom/client";
import { LibraryProvider } from "../../../src/features/library/LibraryContext";
import { LibraryView } from "../../../src/features/library/LibraryView";
import { WorkspaceExplorerPanel } from "../../../src/features/files/WorkspaceExplorerPanel";
import { DockedPanelLayout, DockedPanelMain } from "../../../src/ui/patterns/docked-panel/DockedPanel";
import { initialTransferStationState } from "../../../src/state/transfer-station/state";
import type { TransferStationBinding } from "../../../src/features/transfer-station";
import type { TransferStationItem } from "../../../src/local-backend/transfer-station";
import "../../../src/styles/tokens.css";
import "../../../src/styles/base.css";
import "../../../src/styles/catalyst-skin.css";
const titles = [
  "中国人工智能产业研究：从基础模型到应用落地.pdf",
  "新能源汽车产业链跟踪周报.pdf",
  "关于 Agent 工作流的十个观察",
  "2026 年半导体行业投资展望.pdf",
  "研究访谈纪要与后续问题.md",
  "重点公司季度经营数据.xlsx",
  "技术路线对比与产品规划.pdf",
  "行业周报：需求回暖的早期信号",
];
function Fixture() {
  const [items, setItems] = useState<TransferStationItem[]>(
    titles.map((title, i) => ({
      id: String(i),
      sourceKey: `rss:${i}`,
      title,
      sourceKind: i % 3 === 0 ? "brokerReport" : i % 3 === 1 ? "file" : "rss",
      inReadlist: true,
      favoritedAt: i % 3 === 0 ? Date.now() - i * 1000 : null,
      createdAt: Date.now() - i * 86400000,
      updatedAt: Date.now(),
      status: i === 6 ? "preparing" : i === 7 ? "failed" : "ready",
      error:
        i === 7
          ? {
              code: "source_unavailable",
              message: "暂时无法准备",
              retryable: true,
            }
          : null,
    })),
  );
  const binding: TransferStationBinding = {
    state: { ...initialTransferStationState(), items, loadStatus: "ready" },
    actions: {
      add: async () => {},
      remove: async () => {},
      clear: async () => {},
      dismissFailure: () => {},
      retry: async (id) => {
        setItems((items) =>
          items.map((item) =>
            item.id === id ? { ...item, status: "ready", error: null } : item,
          ),
        );
      },
      resolve: async (id) => ({
        kind: "quote",
        title: items.find((item) => item.id === id)!.title,
        text: "示例资料正文，用于验证资料库预览布局。\n\n这份资料记录了研究中的关键问题、来源与观察。",
      }),
      changeLibrary: async (ids, action, confirm) =>
        setItems((items) =>
          items.flatMap((item) => {
            if (!ids.includes(item.id)) return [item];
            const next = {
              ...item,
              ...(action === "favorite"
                ? { favoritedAt: Date.now() }
                : action === "unfavorite"
                  ? { favoritedAt: null }
                  : { inReadlist: false }),
            };
            return !next.inReadlist && next.favoritedAt == null && confirm
              ? []
              : [next];
          }),
        ),
    },
  };
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "200px minmax(0,1fr)",
        height: "100vh",
      }}
    >
      <aside
        style={{
          padding: "28px 20px",
          background: "#f7f7f6",
          borderRight: "1px solid #e8e8e6",
          lineHeight: 3,
        }}
      >
        <strong>Cata</strong>
        <div>精选频道</div>
        <div>研究仓库</div>
        <div>会议纪要</div>
        <div
          style={{ background: "#e9e8e5", borderRadius: 6, paddingLeft: 10 }}
        >
          资料库
        </div>
        <div>项目与任务</div>
      </aside>
      <LibraryProvider
        renderFilePreview={(_path, title) => <p>{title}</p>}
        binding={binding}
        onOpenLibrary={() => {}}
      >
        {new URLSearchParams(location.search).has("sidebar") ? (
          <DockedPanelLayout>
            <DockedPanelMain>对话与浏览器</DockedPanelMain>
            <WorkspaceExplorerPanel
              activeRootKey={null}
              invalidations={{}}
              pagesByRoot={{}}
              roots={[]}
              onClose={() => {}}
              onLoadPage={() => {}}
              onOpenFile={() => {}}
              onOpenSearch={() => {}}
              onSelectRoot={() => {}}
            />
          </DockedPanelLayout>
        ) : <LibraryView />}
      </LibraryProvider>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
