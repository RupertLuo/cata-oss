import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  EvidenceCard,
  type EvidenceReference,
} from "../../src/features/evidence/EvidenceCard";
import type {
  EvidenceReviewStatus,
  EvidenceReviewWrite,
} from "../../src/features/evidence/evidence-review";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "./preview.css";

const digest = "a".repeat(64);
const reviews = new Map<string, EvidenceReviewStatus>();
let failNextSave = false;
function status(path: string): EvidenceReviewStatus {
  if (!reviews.has(path))
    reviews.set(path, {
      artifactId: `fixture-${path}`,
      digest,
      review: {
        artifactId: `fixture-${path}`,
        digest,
        revision: 0,
        reviewed: false,
        updatedAt: null,
      },
      hasNewerVersion: path === "facts.csv",
      hasOtherVersions: path === "notes.pdf",
    });
  return structuredClone(reviews.get(path)!);
}
Object.defineProperty(window, "catalystDesktop", {
  value: {
    evidence: {
      status: async (_thread: string, source: { path: string }) =>
        status(source.path),
      resolve: async (_thread: string, source: { path: string }) => ({
        path: source.path,
        digest,
      }),
      setReviewed: async (
        _thread: string,
        source: { path: string },
        write: EvidenceReviewWrite,
      ) => {
        if (failNextSave) {
          failNextSave = false;
          throw new Error("Simulated save failure");
        }
        const current = status(source.path);
        if (current.review.revision !== write.expectedRevision)
          throw new Error("evidence_review_conflict");
        current.review = {
          ...current.review,
          reviewed: write.reviewed,
          revision: write.expectedRevision + 1,
          updatedAt: Date.now(),
        };
        reviews.set(source.path, current);
        return structuredClone(current);
      },
    },
  },
});

const examples: EvidenceReference[] = [
  {
    version: 1,
    title: "星河制造 · FY2025 经营数据（虚构）",
    quote: "利润为 12；收入为 100，利润率为 12%。",
    period: "FY2025",
    unit: "百万元",
    currency: "CNY",
    source: {
      type: "artifact",
      path: "facts.csv",
      digest,
      table: { sheet: "经营数据", row: 4, column: 2 },
    },
  },
  {
    version: 1,
    title: "星河制造研究摘要（虚构）",
    quote: "同业利润暂无数据，保留缺失值，不计作零。",
    period: "FY2025",
    source: { type: "artifact", path: "notes.pdf", digest, page: 2 },
  },
];
function App() {
  const [notice, setNotice] = useState("");
  return (
    <main>
      <header className="preview-heading">
        Cata · 来源核对生产组件预览
        <small>
          虚构来源与模拟宿主保存；不代表真实账号、快照或持久化验收。
        </small>
        <nav
          style={{ display: "flex", flexWrap: "wrap", gap: 16, marginTop: 12 }}
        >
          <a href="./index.html">通用问答</a>
          <a href="./controls.html">数据源与模板</a>
          <button
            onClick={() => {
              document.documentElement.dataset.theme =
                document.documentElement.dataset.theme === "catalyst-dark"
                  ? "catalyst"
                  : "catalyst-dark";
            }}
          >
            切换主题
          </button>
          <button
            onClick={() => {
              failNextSave = true;
              setNotice("下一次人工核对将模拟保存失败。");
            }}
          >
            模拟下一次保存失败
          </button>
        </nav>
      </header>
      <p style={{ fontSize: 14, lineHeight: 1.8 }}>
        星河制造 FY2025 利润为 12
        百万元。当前引用保留当时的原表位置；人工核对状态独立于模型生成的文字。
      </p>
      {examples.map((evidence) => (
        <EvidenceCard
          key={evidence.title}
          evidence={evidence}
          threadId="fixture"
          ready
          onOpenFilePath={() =>
            setNotice("已请求打开原始快照；此预览不读取实际文件。")
          }
        />
      ))}
      {notice ? (
        <p role="status" style={{ fontSize: 12 }}>
          {notice}
        </p>
      ) : null}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
