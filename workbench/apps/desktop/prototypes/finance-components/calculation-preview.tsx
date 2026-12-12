// Visual fixture only: synthetic files + simulated Host, production parsing/loading/preview components.
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { parseEvidenceReference } from "../../src/features/evidence/evidence-reference";
import { resolveEvidencePreview } from "../../src/features/evidence/evidence-source";
import {
  previewTargetFromPathLink,
  type FilePreviewTarget,
} from "../../src/features/preview/preview-format";
import { DocumentPreview } from "../../src/features/preview/DocumentPreview";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";

const params = new URLSearchParams(location.search);
// Test a narrow auxiliary pane independently of the desktop shell's 760px window minimum.
document.getElementById("root")!.style.minWidth = "0";
document.body.style.minWidth = "0";
document.documentElement.style.minWidth = "0";
document.documentElement.dataset.theme = params.has("dark")
  ? "catalyst-dark"
  : "catalyst";
const csv = new TextEncoder().encode(
  "date,queue,received,resolved,sla_met,backlog_start\n2026-09-07,Email,42,39,36,8\n2026-09-08,Email,35,37,34,11\n2026-09-09,Email,51,45,41,9\n2026-09-07,Live chat,64,62,60,5\n2026-09-08,Live chat,57,59,58,7\n2026-09-09,Live chat,70,65,61,5\n",
);
const policy = params.get("policy");
const pdf = policy
  ? new Uint8Array(await (await fetch(policy)).arrayBuffer())
  : undefined;
const note = new TextEncoder().encode("The team's SLA target is 95 percent.");
const originals = new Map([
  ["materials/tickets.csv", csv],
  [pdf ? "materials/policy.pdf" : "materials/policy.txt", pdf ?? note],
]);
const sha = async (bytes: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
const hashes = new Map(
  await Promise.all(
    [...originals].map(
      async ([path, bytes]) => [path, await sha(bytes)] as const,
    ),
  ),
);
const calls: unknown[] = [];
(window as any).calculationFixture = {
  calls,
  hashes: Object.fromEntries(hashes),
  simulatedHost: true,
};
Object.defineProperty(window, "catalystDesktop", {
  value: {
    evidence: {
      resolve: async (
        thread: string,
        source: { path: string; digest: string },
      ) => {
        calls.push({ thread, source });
        if (hashes.get(source.path) !== source.digest)
          throw Error("Unknown fixture snapshot");
        return {
          path: `/synthetic/${source.path}`,
          digest: source.digest,
          hasNewerVersion: false,
        };
      },
    },
    readFileBytes: async (path: string) => {
      const bytes = originals.get(path.replace("/synthetic/", ""));
      if (!bytes) return { status: "error", code: "missing" };
      let str = "";
      for (const b of bytes) str += String.fromCharCode(b);
      return { status: "ok", base64: btoa(str) };
    },
  },
});
const source = {
  type: "artifact",
  path: "materials/tickets.csv",
  digest: hashes.get("materials/tickets.csv"),
};
const policyPath = pdf ? "materials/policy.pdf" : "materials/policy.txt";
const ref = parseEvidenceReference(
  JSON.stringify({
    version: 1,
    title: "Email 三天合计达成率",
    source,
    calculation: {
      version: 1,
      inputs: [
        {
          id: "met",
          label: "Email 达标工单（9 月 7–9 日）",
          kind: "table",
          source,
          ranges: [{ startRow: 2, endRow: 4, startColumn: 5, endColumn: 5 }],
          reduce: "sum",
        },
        {
          id: "resolved",
          label: "Email 已解决工单（同一期间）",
          kind: "table",
          source,
          ranges: [{ startRow: 2, endRow: 4, startColumn: 4, endColumn: 4 }],
          reduce: "sum",
        },
        {
          id: "target",
          label: "政策目标（模型提取）",
          kind: "extractedNumber",
          source: {
            type: "artifact",
            path: policyPath,
            digest: hashes.get(policyPath),
            ...(pdf ? { page: 2 } : {}),
          },
          quote: "The team's SLA target is 95 percent.",
          value: "0.95",
        },
      ],
      steps: [
        { id: "rate", op: "divide", args: ["met", "resolved"] },
        { id: "below", op: "lt", args: ["rate", "target"] },
      ],
      result: {
        ref: "rate",
        format: "percent",
        digits: 1,
        expected: params.has("mismatch") ? "95.0%" : "91.7%",
      },
      checks: [
        {
          ref: "below",
          label: "合计达成率低于所提取的政策目标",
          expected: true,
        },
      ],
      formula: "SUM(E2:E4) / SUM(D2:D4)",
    },
  }),
)!;
const initial = previewTargetFromPathLink(
  (await resolveEvidencePreview(ref, "synthetic-calculation-task")).path,
);
function App() {
  const [target, setTarget] = useState<FilePreviewTarget>(initial);
  return (
    <main
      style={{
        height: "100vh",
        maxWidth: Number(params.get("width") ?? 520),
        margin: "0 auto",
        display: "flex",
        flexDirection: "column",
        background: "var(--cw-surface)",
        color: "var(--cw-text)",
      }}
    >
      <div
        style={{
          padding: "8px 14px",
          fontSize: 11,
          color: "var(--cw-text-muted)",
          borderBottom: "1px solid var(--cw-border)",
        }}
      >
        生产组件 · 合成文件与模拟宿主，仅验证计算与视觉
        {target !== initial ? (
          <button onClick={() => setTarget(initial)}>返回计算依据</button>
        ) : null}
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <DocumentPreview
          target={target}
          onOpenFilePath={(path) => setTarget(previewTargetFromPathLink(path))}
          onOpenWithDefault={() => {
            throw Error("No external opener in fixture");
          }}
        />
      </div>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
