import { createElement, useEffect, useRef, useState } from "react";
import { ChartNoAxesCombined, Maximize2, RotateCcw, X } from "lucide-react";
import "./InlineVisualization.css";
import { themeColorScheme } from "../../platform/workbench-theme";
import { getVisualizationHost } from "../../platform/visualization-host";

export interface VisualizationReference {
  version: 1;
  path: string;
  digest: string;
  title: string;
}
export function parseVisualizationReference(
  code: string,
): VisualizationReference | null {
  try {
    const value = JSON.parse(code);
    if (
      !value ||
      value.version !== 1 ||
      typeof value.path !== "string" ||
      !value.path.endsWith(".html") ||
      value.path.length > 512 ||
      value.path.includes("\\") ||
      value.path
        .split("/")
        .some((part: string) => !part || part === "." || part === "..") ||
      /^[a-z]+:/i.test(value.path) ||
      !/^[a-f0-9]{64}$/.test(value.digest) ||
      typeof value.title !== "string" ||
      value.title.length > 160 ||
      Object.keys(value).some(
        (key) => !["version", "path", "digest", "title"].includes(key),
      )
    )
      return null;
    return value;
  } catch {
    return null;
  }
}

export function InlineVisualization({
  reference,
  threadId,
  ready,
  onFollowup,
}: {
  reference: VisualizationReference;
  threadId?: string;
  ready: boolean;
  onFollowup?: (text: string) => void;
}) {
  const root = useRef<HTMLElement>(null);
  const guest = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  const [opened, setOpened] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState(false);
  const [frame, setFrame] = useState<{
    id: string;
    url: string;
    partition: string;
  }>();
  const [height, setHeight] = useState(400);
  const [proposal, setProposal] = useState("");
  const [theme, setTheme] = useState(() =>
    themeColorScheme(document.documentElement.dataset.theme),
  );
  const host = getVisualizationHost();
  const key = JSON.stringify(reference);
  useEffect(() => {
    const observer = new MutationObserver(() =>
      setTheme(themeColorScheme(document.documentElement.dataset.theme)),
    );
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (host && frame) void host.theme(frame.id, theme).catch(() => {});
  }, [host, frame, theme]);
  useEffect(() => {
    const element = root.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => setVisible(entries.some((entry) => entry.isIntersecting)),
      { rootMargin: "120px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!host || !threadId || !ready || !visible || !opened) {
      setFrame(undefined);
      return;
    }
    let disposed = false;
    let id: string | undefined;
    setError(false);
    setProposal("");
    const openSnapshot = async () => {
      for (let retry = 0; ; retry++) {
        if (disposed) return undefined;
        try {
          return await host.open({
            threadId,
            reference: JSON.parse(key) as VisualizationReference,
          });
        } catch (error) {
          if (
            retry >= 4 ||
            !(error instanceof Error) ||
            !error.message.includes("snapshot is not ready")
          )
            throw error;
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(4000, 500 * 2 ** retry)),
          );
        }
      }
    };
    void openSnapshot()
      .then((value) => {
        if (!value) return;
        id = value.id;
        if (disposed) {
          void host.close(id).catch(() => {});
          return;
        }
        setFrame(value);
      })
      .catch(() => {
        if (!disposed) setError(true);
      });
    return () => {
      disposed = true;
      if (id) void host.close(id).catch(() => {});
      setFrame(undefined);
    };
  }, [host, threadId, ready, visible, opened, key, attempt]);
  useEffect(() => {
    const element = guest.current;
    if (!element) return;
    const failed = () => {
      setError(true);
      setProposal("");
      if (host && frame) void host.close(frame.id).catch(() => {});
      setFrame(undefined);
    };
    const message = (event: Event) => {
      const payload = event as unknown as { channel: string; args: unknown[] };
      if (
        payload.channel !== "cata-visualization" ||
        !Array.isArray(payload.args) ||
        payload.args.length !== 1
      )
        return;
      const data = payload.args[0] as {
        version?: unknown;
        kind?: unknown;
        value?: unknown;
      } | null;
      if (!data || data.version !== 1) return;
      if (data.kind === "ready" && host && frame)
        void host.theme(frame.id, theme).catch(() => {});
      if (
        data.kind === "resize" &&
        typeof data.value === "number" &&
        Number.isFinite(data.value)
      )
        setHeight(Math.max(240, Math.min(720, data.value)));
      if (
        data.kind === "followup" &&
        typeof data.value === "string" &&
        data.value.length <= 4000
      )
        setProposal(data.value);
    };
    element.addEventListener("render-process-gone", failed);
    element.addEventListener("did-fail-load", failed);
    element.addEventListener("ipc-message", message);
    return () => {
      element.removeEventListener("render-process-gone", failed);
      element.removeEventListener("did-fail-load", failed);
      element.removeEventListener("ipc-message", message);
    };
  }, [frame, host, theme]);
  return (
    <section
      className={`inline-vis${expanded ? " is-expanded" : ""}`}
      ref={root}
      aria-label={reference.title || "交互图表"}
    >
      <header>
        <span>
          <ChartNoAxesCombined size={15} />
          {reference.title || "交互图表"}
        </span>
        <div>
          <button
            type="button"
            aria-label={expanded ? "收起图表" : "展开图表"}
            onClick={() => setExpanded((value) => !value)}
          >
            <Maximize2 size={14} />
          </button>
          {opened ? (
            <button
              type="button"
              aria-label="关闭图表"
              onClick={() => setOpened(false)}
            >
              <X size={14} />
            </button>
          ) : null}
        </div>
      </header>
      {!host ? (
        <p>此宿主暂不支持内联交互，可从文件预览打开 HTML。</p>
      ) : !ready ? (
        <p role="status">等待图表生成完成…</p>
      ) : !opened ? (
        <button
          type="button"
          className="inline-vis-retry"
          onClick={() => setOpened(true)}
        >
          重新打开图表
        </button>
      ) : error ? (
        <div className="inline-vis-failure">
          <p>图表暂不可用，或已因资源占用过高停止。</p>
          <button
            type="button"
            onClick={() => setAttempt((value) => value + 1)}
          >
            <RotateCcw size={14} />
            重新加载
          </button>
        </div>
      ) : frame ? (
        createElement("webview", {
          ref: guest,
          src: frame.url,
          partition: frame.partition,
          className: "inline-vis-guest",
          style: expanded ? undefined : { height },
        })
      ) : (
        <div
          className="inline-vis-placeholder"
          style={expanded ? undefined : { height }}
          role="status"
        >
          {visible ? "正在读取图表快照…" : "图表已暂停"}
        </div>
      )}
      {proposal && opened && !error && frame && onFollowup ? (
        <div className="inline-vis-followup">
          <p>{proposal}</p>
          <button
            type="button"
            onClick={() => {
              onFollowup(proposal);
              setProposal("");
            }}
          >
            将这些条件加入对话草稿
          </button>
        </div>
      ) : null}
      <footer>独立交互 · 重新打开会重置筛选与临时参数</footer>
    </section>
  );
}
