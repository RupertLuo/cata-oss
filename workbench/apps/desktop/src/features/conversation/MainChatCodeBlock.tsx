// Boundary: Main conversation Markdown code presentation — syntax highlight (shiki), Mermaid diagrams,
// and local clipboard feedback only. The heavy renderers (shiki, mermaid) are dynamically imported so
// they never weigh on the initial bundle — they load the first time a code/mermaid block is shown.

import {
  Children,
  isValidElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

import { CwSpinner } from "../../ui/components/feedback/Loading";
import {
  recordBestEffortFailure,
  recordFailure,
} from "../../platform/error-diagnostics";
import { themeColorScheme } from "../../platform/workbench-theme";
import { createRenderScheduler } from "./conversation-render-scheduler";
import { EvidenceCard, parseEvidenceReference } from "../evidence/EvidenceCard";
import {
  InlineVisualization,
  parseVisualizationReference,
} from "../visualizations/InlineVisualization";

const shikiScheduler = createRenderScheduler({
  maxConcurrent: 2,
  maxQueued: 32,
});
const mermaidScheduler = createRenderScheduler({
  maxConcurrent: 1,
  maxQueued: 16,
});
const MERMAID_RENDER_TIMEOUT_MS = 15_000;
const mermaidCircuitListeners = new Set<() => void>();
let mermaidCircuitOpen = false;

export function MainChatCodeBlock({
  children,
  threadId,
  ready = false,
  artifactUnavailable = false,
  plainCode = false,
  onFollowup,
  onOpenFilePath,
}: {
  children: ReactNode;
  threadId?: string;
  ready?: boolean;
  artifactUnavailable?: boolean;
  plainCode?: boolean;
  onFollowup?: (text: string) => void;
  onOpenFilePath?: (path: string) => unknown;
}) {
  // Dispatch only — no hooks here — so the mermaid vs. highlighted branches keep stable hook order.
  const code = reactNodeText(children).trimEnd();
  const language = codeLanguage(children);
  if (!code.trim() && (language === "cata-visualization" || language === "cata-evidence")) return null;
  if (
    artifactUnavailable &&
    (language === "cata-visualization" || language === "cata-evidence")
  ) {
    return <p role="status">本轮未完成，未保存可验证的产物快照。</p>;
  }
  if (language === "cata-evidence" && threadId) {
    const evidence = parseEvidenceReference(code);
    if (evidence)
      return (
        <EvidenceCard
          evidence={evidence}
          threadId={threadId}
          ready={ready}
          onOpenFilePath={onOpenFilePath}
        />
      );
    if (!ready) return <p role="status">正在整理引用…</p>;
  }
  if (language === "cata-visualization" && threadId) {
    const reference = parseVisualizationReference(code);
    if (reference)
      return (
        <InlineVisualization
          reference={reference}
          threadId={threadId}
          ready={ready}
          onFollowup={onFollowup}
        />
      );
    if (!ready) return <p role="status">正在生成图表引用…</p>;
  }
  if (language === "cata-visualization" || language === "cata-evidence") {
    // Reserved payloads are product references, never user-facing source-code fallbacks.
    // Empty examples and malformed completed references must not create blank code panels.
    if (!code.trim()) return null;
    return <p role="status">{language === "cata-visualization" ? "图表引用暂时无法显示，请通过交付文件预览。" : "来源引用暂时无法显示，请通过原始文件核对。"}</p>;
  }
  if (plainCode) return <pre>{children}</pre>;
  if (language === "mermaid") return <MermaidBlock code={code} />;
  return (
    <HighlightedCodeBlock code={code} language={language}>
      {children}
    </HighlightedCodeBlock>
  );
}

function HighlightedCodeBlock({
  children,
  code,
  language,
}: {
  children: ReactNode;
  code: string;
  language: string | undefined;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [highlighted, setHighlighted] = useState<{
    key: string;
    html: string;
  } | null>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightKey = `${language ?? "text"}\0${code}`;

  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    [],
  );

  // Lazy-load shiki only when a code block actually renders. Dual theme (defaultColor:false) emits
  // --shiki-light/--shiki-dark CSS vars that the stylesheet switches on the Cata dark theme. An
  // unknown language or load failure leaves `highlighted` null and we fall back to the plain <pre>.
  useEffect(() => {
    const controller = new AbortController();
    void shikiScheduler
      .schedule(async (signal) => {
        const { codeToHtml } = await import("shiki");
        signal?.throwIfAborted();
        return codeToHtml(code, {
          lang: language || "text",
          themes: { light: "github-light", dark: "github-dark" },
          defaultColor: false,
        });
      }, controller.signal)
      .then((html) => {
        if (!controller.signal.aborted)
          setHighlighted({ key: highlightKey, html });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        // error-policy: best-effort syntax highlighting falls back to the plain code block
        recordBestEffortFailure("conversation.code.highlight", error);
        setHighlighted(null);
      });
    return () => {
      controller.abort();
    };
  }, [code, highlightKey, language]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopyState("copied");
    } catch (error) {
      recordFailure("conversation.code.copy", error);
      setCopyState("failed");
    }
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setCopyState("idle"), 1_400);
  };

  const copyLabel =
    copyState === "copied"
      ? "已复制"
      : copyState === "failed"
        ? "复制失败"
        : "复制代码";

  return (
    <div className="main-chat-code-block">
      <div className="main-chat-code-toolbar">
        <span>{language ?? "代码"}</span>
        <button
          aria-label={copyLabel}
          onClick={() => void copy()}
          type="button"
        >
          {copyLabel}
        </button>
      </div>
      {highlighted?.key === highlightKey ? (
        <div
          className="shiki-code"
          dangerouslySetInnerHTML={{ __html: highlighted.html }}
        />
      ) : (
        <pre>{children}</pre>
      )}
    </div>
  );
}

function MermaidBlock({ code }: { code: string }) {
  const [result, setResult] = useState<{
    key: string;
    status: "rendered" | "failed";
    svg?: string;
  } | null>(null);
  const theme =
    themeColorScheme(document.documentElement.dataset.theme) === "dark"
      ? "dark"
      : "default";
  const renderKey = `${theme}\0${code}`;

  useEffect(() => {
    if (mermaidCircuitOpen) {
      setResult({ key: renderKey, status: "failed" });
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    const failForOpenCircuit = () => {
      controller.abort();
      if (active) setResult({ key: renderKey, status: "failed" });
    };
    mermaidCircuitListeners.add(failForOpenCircuit);
    // Lazy-load mermaid; securityLevel "strict" sanitizes the agent-authored diagram source.
    void mermaidScheduler
      .schedule(async (signal) => {
        const timeout = window.setTimeout(
          openMermaidCircuit,
          MERMAID_RENDER_TIMEOUT_MS,
        );
        try {
          const { default: mermaid } = await import("mermaid");
          signal?.throwIfAborted();
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme,
          });
          signal?.throwIfAborted();
          const id = `mermaid-${Math.random().toString(36).slice(2)}`;
          const { svg: rendered } = await mermaid.render(id, code);
          signal?.throwIfAborted();
          return rendered;
        } finally {
          window.clearTimeout(timeout);
        }
      }, controller.signal)
      .then((svg) => {
        mermaidCircuitListeners.delete(failForOpenCircuit);
        if (!controller.signal.aborted) {
          setResult({ key: renderKey, status: "rendered", svg });
        }
      })
      .catch((error) => {
        mermaidCircuitListeners.delete(failForOpenCircuit);
        if (!active || controller.signal.aborted) return;
        // error-policy: best-effort Mermaid rendering falls back to the original diagram source
        recordBestEffortFailure("conversation.mermaid.render", error);
        setResult({ key: renderKey, status: "failed" });
      });
    return () => {
      active = false;
      mermaidCircuitListeners.delete(failForOpenCircuit);
      controller.abort();
    };
  }, [code, renderKey, theme]);

  // On a render error fall back to showing the diagram source, so nothing is silently lost.
  if (result?.key === renderKey && result.status === "failed") {
    return (
      <div className="main-chat-code-block">
        <div className="main-chat-code-toolbar">
          <span>mermaid</span>
        </div>
        <pre>{code}</pre>
      </div>
    );
  }
  if (result?.key !== renderKey || !result.svg) {
    return (
      <div className="mermaid-diagram is-loading" role="status">
        <CwSpinner size={14} /> 正在渲染图表…
      </div>
    );
  }
  return (
    <div
      className="mermaid-diagram"
      dangerouslySetInnerHTML={{ __html: result.svg }}
    />
  );
}

function openMermaidCircuit(): void {
  if (mermaidCircuitOpen) return;
  mermaidCircuitOpen = true;
  // error-policy: best-effort Mermaid timeout diagnostics accompany the original-source fallback
  recordBestEffortFailure(
    "conversation.mermaid.render",
    new Error(`Mermaid render exceeded ${MERMAID_RENDER_TIMEOUT_MS}ms`),
  );
  for (const fail of mermaidCircuitListeners) fail();
  mermaidCircuitListeners.clear();
}

export function reactNodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(reactNodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node))
    return reactNodeText(node.props.children);
  return "";
}

function codeLanguage(children: ReactNode): string | undefined {
  const codeElement = Children.toArray(children).find((child) =>
    isValidElement<{ className?: string }>(child),
  );
  if (!isValidElement<{ className?: string }>(codeElement)) return undefined;
  return codeElement.props.className?.match(/(?:^|\s)language-([^\s]+)/)?.[1];
}
