import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ConversationTimeline } from "../../../src/features/conversation/ConversationTimeline";
import { FileExplorer } from "../../../src/features/files/FileExplorer";
import { LibraryProvider, useLibrary } from "../../../src/features/library/LibraryContext";
import type { TransferStationBinding } from "../../../src/features/transfer-station";
import { initialTransferStationState } from "../../../src/state/transfer-station/state";
import "../../../src/styles/tokens.css";
import "../../../src/styles/base.css";
import "../../../src/styles/catalyst-skin.css";
import "../../../src/ui/overlay/overlay.css";
import "../../../src/features/conversation/ConversationTimeline.css";

function Source({ onOpen }: { onOpen: () => void }) {
  const library = useLibrary()!;
  return <button onContextMenu={(event) => library.openSourceMenu(
    event, { kind: "wechat", articleId: "article-1", canonicalUrl: "https://example.com/article-1" }, onOpen,
  )}>公众号文章</button>;
}

function Fixture() {
  const [action, setAction] = useState("");
  const binding: TransferStationBinding = {
    state: { ...initialTransferStationState(), loadStatus: "ready" },
    actions: {
      add: async () => {}, remove: async () => {}, clear: async () => {},
      dismissFailure: () => {}, retry: async () => {},
      resolve: async () => ({ kind: "quote", title: "资料", text: "正文" }),
      saveLibrary: async (_source, favorite) => { setAction(favorite ? "favorite" : "readlist"); },
    },
  };
  return <LibraryProvider binding={binding} onOpenLibrary={() => {}} renderFilePreview={() => null}>
    <main style={{ padding: 24 }}>
      <Source onOpen={() => setAction("open-source")} />
      <output data-testid="action">{action}</output>
      <FileExplorer
        onLoadPage={() => {}}
        root={{ key: "fixture", kind: "taskWorkspace", label: "任务文件",
          target: { type: "threadWorkspace", threadId: "thread-1" }, displayPath: "/fixture" }}
        pages={{ "": { rootKey: "fixture", directory: "", newEntries: [], nextOffset: null, revision: "1",
          entries: [{ rootKey: "fixture", relativePath: "manifest.json", name: "manifest.json",
            kind: "file", size: 42, modifiedAt: 1 }] } }}
      />
      <ConversationTimeline
        interactions={[]} onRespond={async () => {}}
        onOpenFilePath={() => setAction("preview")} surface="main"
        thread={{ id: "thread-1", name: null, preview: "done", ephemeral: false,
          modelProvider: "fixture", cwd: "/fixture",
          turns: [{ id: "turn-1", state: "completed", items: [{ id: "agent-1",
            kind: "agentMessage", state: "completed",
            text: "已完成 [semiconductor-industry-trends_20260907_204014.pptx](/fixture/semiconductor-industry-trends_20260907_204014.pptx)" }] }] }}
      />
    </main>
  </LibraryProvider>;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
