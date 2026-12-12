// Boundary: Workbench Renderer document preview; renders artifact/file bytes in-app via open-source
// engines (pdfjs / docx-preview / SheetJS) and defers unsupported formats to the desktop opener.

import { ChevronDown, ExternalLink, FileWarning, Loader2 } from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import ReactMarkdown from "react-markdown";
import { markdownUrlTransform } from "../files/markdown-url";
import {
  documentRemarkPlugins,
  documentRehypePlugins,
  MarkdownTable,
} from "../common/markdown-presentation";

import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import {
  localFilePathFromHref,
  repairLocalFileLinks,
} from "../files/file-link";
import { type FilePreviewTarget } from "./preview-format";
import {
  clampPreviewZoom,
  formatPreviewZoomPercent,
  parsePreviewZoomPercent,
  previewZoomFromWheel,
} from "./preview-zoom";
import { LocalHtmlWebview } from "./LocalHtmlWebview";
import { PdfDocumentPreview } from "./PdfDocumentPreview";
import { CataOfficeEditorPreview } from "../../platform/CataOfficeEditorPreview";
import { CodePreview } from "./CodePreview";
import type { CataOfficeCloseRequest } from "../../platform/CataOfficeEditorPreview";
import { useDocumentPreviewContent } from "./useDocumentPreviewContent";
import "./document-preview.css";
import { CalculationEvidencePreview } from "../evidence/CalculationEvidencePreview";

const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

/**
 * A previewed Markdown deliverable renders as the document it is, not as its own syntax. Links keep
 * the shell's two-way split: a local path opens the preview, everything else carries
 * `data-inapp-link` so the shell routes it into the embedded browser.
 */
function MarkdownPreview({
  onOpenFilePath,
  text,
}: {
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
  text: string;
}) {
  return (
    <div className="document-preview-markdown">
      <ReactMarkdown
        components={{
          a: ({ children, href }) => {
            const filePath = localFilePathFromHref(href);
            if (filePath) {
              return (
                <a
                  className="message-file-link"
                  data-file-path={filePath}
                  href={href}
                  onClick={(event) => {
                    event.preventDefault();
                    void onOpenFilePath?.(filePath);
                  }}
                >
                  {children}
                </a>
              );
            }
            return (
              <a
                data-inapp-link="true"
                href={href}
                rel="noopener noreferrer"
                target="_blank"
              >
                {children}
              </a>
            );
          },
          table: MarkdownTable,
        }}
        rehypePlugins={documentRehypePlugins}
        remarkPlugins={documentRemarkPlugins}
        urlTransform={markdownUrlTransform}
      >
        {repairLocalFileLinks(text)}
      </ReactMarkdown>
    </div>
  );
}

export function DocumentPreview(
  props: Parameters<typeof FileDocumentPreview>[0],
) {
  return props.target.calculation ? (
    <CalculationEvidencePreview
      ticket={props.target.calculation}
      active={props.active}
      onOpenFilePath={props.onOpenFilePath}
    />
  ) : (
    <FileDocumentPreview {...props} />
  );
}

function FileDocumentPreview({
  target,
  refreshContext,
  onOpenFilePath,
  onOpenWithDefault,
  reloadKey,
  initialScrollTop,
  onScrollChange,
  active = true,
  onCloseRequestChange,
}: {
  target: FilePreviewTarget;
  refreshContext?: string;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
  onOpenWithDefault: (target: FilePreviewTarget) => Promise<unknown> | unknown;
  reloadKey?: number;
  initialScrollTop?: number;
  onScrollChange?: (scrollTop: number) => void;
  active?: boolean;
  onCloseRequestChange?(request: CataOfficeCloseRequest | null): void;
}) {
  const [pdfLayoutReady, setPdfLayoutReady] = useState(false);
  const [pdfToolbarHost, setPdfToolbarHost] = useState<HTMLDivElement | null>(
    null,
  );
  const [zoom, setZoom] = useState(1);
  const [zoomDraft, setZoomDraft] = useState("100%");
  const [zoomEditing, setZoomEditing] = useState(false);
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  const [openFailure, setOpenFailure] = useState<AppFailure | null>(null);
  // Panels stay mounted for tab switching, but an unopened Office tab must not start a host editor.
  const [activatedPath, setActivatedPath] = useState<string | null>(() =>
    active ? target.path : null,
  );
  const contentPathRef = useRef<string | null>(null);
  const pendingScrollRestoreRef = useRef<{
    generation: number;
    scrollTop: number;
  } | null>(null);
  const scrollPersistenceSuspendedRef = useRef(true);
  const openGenerationRef = useRef(0);
  const targetPathRef = useRef(target.path);
  targetPathRef.current = target.path;
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scaleRef = useRef<HTMLDivElement>(null);
  const autoFitRef = useRef(true);
  const zoomRef = useRef(1);
  const cancelZoomBlurRef = useRef(false);
  zoomRef.current = zoom;

  const { state, kind, contentGenerationRef, setFailure, failRender } =
    useDocumentPreviewContent({
      target,
      reloadKey,
      onLoadStart: (contentGeneration) => {
        const samePathReload = contentPathRef.current === target.path;
        const pendingScrollRestore = pendingScrollRestoreRef.current;
        const scrollTop = samePathReload
          ? scrollPersistenceSuspendedRef.current && pendingScrollRestore
            ? pendingScrollRestore.scrollTop
            : (bodyRef.current?.scrollTop ?? initialScrollTop ?? 0)
          : (initialScrollTop ?? 0);
        contentPathRef.current = target.path;
        pendingScrollRestoreRef.current = {
          generation: contentGeneration,
          scrollTop,
        };
        scrollPersistenceSuspendedRef.current = true;
        const host = canvasHostRef.current;
        setPdfLayoutReady(false);
        setZoom(1);
        setZoomEditing(false);
        setZoomMenuOpen(false);
        autoFitRef.current = true;
        if (host) host.replaceChildren();
      },
    });
  useEffect(() => {
    openGenerationRef.current += 1;
    setOpenFailure(null);
  }, [target.path]);

  const openWithDefault = () => {
    const generation = ++openGenerationRef.current;
    const path = target.path;
    setOpenFailure(null);
    void (async () => onOpenWithDefault(target))().catch((error) => {
      recordFailure("document-preview.open-default", error);
      if (
        openGenerationRef.current !== generation ||
        targetPathRef.current !== path
      )
        return;
      setOpenFailure(
        toAppFailure(error, {
          status: null,
          code: "artifact_open_failed",
          message: "无法用默认程序打开该文件。",
          action: "请检查文件是否仍然存在后重试。",
          retryable: true,
          diagnostic: null,
        }),
      );
    });
  };

  useEffect(() => {
    if (!zoomEditing) setZoomDraft(formatPreviewZoomPercent(zoom));
  }, [zoom, zoomEditing]);

  const commitZoomDraft = () => {
    const parsed = parsePreviewZoomPercent(zoomDraft);
    if (parsed !== null) {
      autoFitRef.current = false;
      setZoom(parsed);
      setZoomDraft(formatPreviewZoomPercent(parsed));
    } else {
      setZoomDraft(formatPreviewZoomPercent(zoomRef.current));
    }
    setZoomEditing(false);
  };

  const cancelZoomEdit = (input: HTMLInputElement) => {
    cancelZoomBlurRef.current = true;
    setZoomDraft(formatPreviewZoomPercent(zoomRef.current));
    setZoomEditing(false);
    input.blur();
  };

  const shouldMountCataOffice =
    state.status === "cata-office" &&
    activatedPath === target.path;
  const scaleZoomable = kind === "pdf" || kind === "image";
  const pannable = kind === "pdf" || kind === "image";
  const showImageToolbar = state.status === "image";

  useEffect(() => {
    if (active) setActivatedPath(target.path);
  }, [active, target.path]);

  // Scale the content to fit the panel width so a page-sized artifact opens "just right" instead of
  // overflowing. Never upscales past 100%.
  const fitToWidth = useCallback(() => {
    const body = bodyRef.current;
    const scale = scaleRef.current;
    if (!body || !scale) return;
    const currentZoom = zoomRef.current || 1;
    const naturalWidth = scale.getBoundingClientRect().width / currentZoom;
    if (naturalWidth <= 0) return;
    // Leave breathing room on both sides so the page never touches the panel edges.
    const ratio = (body.clientWidth - 72) / naturalWidth;
    setZoom(clampPreviewZoom(Math.min(1, ratio)));
  }, []);

  // Auto-fit once the page-based content has been laid out.
  useEffect(() => {
    if (!scaleZoomable) return;
    if (state.status !== "image" && state.status !== "pdf") return;
    const body = bodyRef.current;
    if (!body) return;
    let raf = 0;
    const refit = () => {
      if (!autoFitRef.current) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (autoFitRef.current) fitToWidth();
      });
    };
    refit();
    const observer = new ResizeObserver(refit);
    observer.observe(body);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [fitToWidth, scaleZoomable, state.status]);

  // Each load generation owns one scroll snapshot. A same-path reload captures the live position
  // before loading collapses the old layout, then restores it only after the replacement layout is
  // ready. Keeping persistence suspended through the restore prevents transient zeroes from
  // overwriting the tab controller's remembered position.
  useEffect(() => {
    const readyGeneration =
      state.status === "pdf"
        ? pdfLayoutReady
          ? state.generation
          : null
        : state.status === "image" ||
            state.status === "text" ||
            state.status === "code" ||
            state.status === "markdown"
          ? state.generation
          : null;
    if (readyGeneration === null) return;
    const pending = pendingScrollRestoreRef.current;
    if (!pending || pending.generation !== readyGeneration) return;
    const body = bodyRef.current;
    if (!body) return;
    // An explicit source citation wins over the tab's remembered reading position.
    // PdfDocumentPreview applies it after painting and auto-fit have settled.
    if (state.status === "pdf" && target.evidence?.page) {
      pendingScrollRestoreRef.current = null;
      scrollPersistenceSuspendedRef.current = false;
      return;
    }
    let releaseRaf = 0;
    const restoreRaf = requestAnimationFrame(() => {
      if (
        contentGenerationRef.current !== pending.generation ||
        pendingScrollRestoreRef.current !== pending
      )
        return;
      body.scrollTop = pending.scrollTop;
      releaseRaf = requestAnimationFrame(() => {
        if (
          contentGenerationRef.current !== pending.generation ||
          pendingScrollRestoreRef.current !== pending
        )
          return;
        pendingScrollRestoreRef.current = null;
        scrollPersistenceSuspendedRef.current = false;
      });
    });
    return () => {
      cancelAnimationFrame(restoreRaf);
      cancelAnimationFrame(releaseRaf);
    };
  }, [state, pdfLayoutReady, target.evidence?.page]);

  const onWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!scaleZoomable || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    autoFitRef.current = false;
    setZoom((current) =>
      previewZoomFromWheel(current, event.deltaY, event.deltaMode),
    );
  };

  const panState = useRef<{
    x: number;
    y: number;
    left: number;
    top: number;
  } | null>(null);
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pannable || event.button !== 0) return;
    const body = bodyRef.current;
    if (!body) return;
    panState.current = {
      x: event.clientX,
      y: event.clientY,
      left: body.scrollLeft,
      top: body.scrollTop,
    };
    body.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panState.current;
    const body = bodyRef.current;
    if (!pan || !body) return;
    body.scrollLeft = pan.left - (event.clientX - pan.x);
    body.scrollTop = pan.top - (event.clientY - pan.y);
  };
  const endPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!panState.current) return;
    panState.current = null;
    bodyRef.current?.releasePointerCapture(event.pointerId);
  };

  return (
    <div className="document-preview" aria-label={`${target.name} 预览`}>
      {target.evidence ? (
        <aside className="document-evidence-caption">
          <strong>{target.evidence.title}</strong>
          {target.evidence.quote ? <p>{target.evidence.quote}</p> : null}
          {state.status !== "pdf" &&
          state.status !== "loading" &&
          state.status !== "error" ? (
            <small>
              {state.status === "cata-office"
                ? target.evidence.table
                  ? `来源快照 · 只读 · ${target.evidence.table.sheet ?? "工作表"} 第 ${target.evidence.table.row} 行${target.evidence.table.column ? `，第 ${target.evidence.table.column} 列` : ""}`
                  : target.evidence.page
                    ? `来源快照 · 只读 · 第 ${target.evidence.page} 页`
                    : "整文件引用 · 未提供具体行列，无法高亮"
                : "已打开来源快照；此格式暂不支持片段定位。"}
            </small>
          ) : null}
        </aside>
      ) : null}
      {openFailure ? (
        <ErrorNotice compact context="打开文件失败" failure={openFailure} />
      ) : null}
      {state.status === "pdf" ? (
        <div className="document-preview-pdf-tools" ref={setPdfToolbarHost} />
      ) : null}
      <div
        className={`document-preview-body${pannable && (state.status === "image" || state.status === "pdf") ? " is-pannable" : ""}${state.status === "cata-office" ? " is-cata-office" : ""}${state.status === "markdown" ? " is-markdown" : ""}${state.status === "text" ? " is-text" : ""}${state.status === "code" ? " is-code" : ""}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onScroll={(event) => {
          if (scrollPersistenceSuspendedRef.current) return;
          onScrollChange?.(event.currentTarget.scrollTop);
        }}
        onWheel={onWheel}
        ref={bodyRef}
      >
        {showImageToolbar ? (
          <div className="document-preview-actions">
            <div
              className="document-preview-zoom"
              onPointerDown={(event) => event.stopPropagation()}
            >
              <div className="document-preview-zoom-control">
                <input
                  aria-label="缩放比例"
                  className="document-preview-zoom-input"
                  inputMode="numeric"
                  onBlur={() => {
                    if (cancelZoomBlurRef.current) {
                      cancelZoomBlurRef.current = false;
                      return;
                    }
                    commitZoomDraft();
                  }}
                  onChange={(event) => setZoomDraft(event.currentTarget.value)}
                  onFocus={(event) => {
                    setZoomEditing(true);
                    setZoomDraft(formatPreviewZoomPercent(zoomRef.current));
                    event.currentTarget.select();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitZoomDraft();
                      event.currentTarget.blur();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      cancelZoomEdit(event.currentTarget);
                    }
                  }}
                  spellCheck={false}
                  value={zoomDraft}
                />
                <CatalystMenu.Root
                  onOpenChange={setZoomMenuOpen}
                  open={zoomMenuOpen}
                >
                  <CatalystMenu.Trigger
                    aria-label="打开缩放选项"
                    className="document-preview-zoom-trigger"
                  >
                    <ChevronDown aria-hidden="true" size={13} />
                  </CatalystMenu.Trigger>
                  <CatalystMenu.Portal>
                    <CatalystMenu.Positioner align="end" sideOffset={4}>
                      <CatalystMenu.Popup
                        aria-label="预览缩放"
                        className="document-preview-zoom-menu"
                      >
                        <CatalystMenu.Item
                          onClick={() => {
                            autoFitRef.current = true;
                            fitToWidth();
                            setZoomMenuOpen(false);
                          }}
                        >
                          适应宽度
                        </CatalystMenu.Item>
                        <CatalystMenu.Separator className="document-preview-zoom-sep" />
                        {ZOOM_PRESETS.map((preset) => (
                          <CatalystMenu.Item
                            className={
                              Math.round(zoom * 100) ===
                              Math.round(preset * 100)
                                ? "is-active"
                                : ""
                            }
                            key={preset}
                            onClick={() => {
                              autoFitRef.current = false;
                              setZoom(preset);
                              setZoomMenuOpen(false);
                            }}
                          >
                            {Math.round(preset * 100)}%
                          </CatalystMenu.Item>
                        ))}
                      </CatalystMenu.Popup>
                    </CatalystMenu.Positioner>
                  </CatalystMenu.Portal>
                </CatalystMenu.Root>
              </div>
            </div>
          </div>
        ) : null}
        {state.status === "loading" ? (
          <div className="document-preview-state" role="status">
            <Loader2
              aria-hidden="true"
              className="document-preview-spin"
              size={18}
            />
            正在加载预览…
          </div>
        ) : null}
        {state.status === "error" ? (
          <div className="document-preview-state is-error">
            <FileWarning aria-hidden="true" size={18} />
            <ErrorNotice context="文档预览失败" failure={state.failure} />
          </div>
        ) : null}
        {state.status === "unsupported" ? (
          <div className="document-preview-state">
            <FileWarning aria-hidden="true" size={18} />
            <p>
              {state.kind === "presentation"
                ? "演示文稿（PPT）暂不支持内联预览。"
                : "该文件类型暂不支持内联预览。"}
            </p>
            <button
              className="primary-button"
              onClick={openWithDefault}
              type="button"
            >
              <ExternalLink aria-hidden="true" size={14} />
              用默认程序打开
            </button>
          </div>
        ) : null}
        {state.status === "html" ? (
          <div className="document-preview-webview">
            <LocalHtmlWebview
              active={active}
              url={state.url}
              reloadKey={reloadKey}
              onFail={setFailure}
            />
          </div>
        ) : null}
        {state.status === "markdown" ? (
          <MarkdownPreview onOpenFilePath={onOpenFilePath} text={state.text} />
        ) : null}
        {state.status === "text" ? (
          <pre className="document-preview-text">{state.text}</pre>
        ) : null}
        {state.status === "code" ? (
          <CodePreview code={state.text} name={target.name} />
        ) : null}
        {shouldMountCataOffice ? (
          <CataOfficeEditorPreview
            refreshContext={refreshContext}
            active={active}
            onCloseRequestChange={onCloseRequestChange}
            path={target.path}
            source={target.evidence}
            locationRevision={target.locationRevision}
            onFailure={failRender}
          />
        ) : null}
        <div
          className="document-preview-scale"
          hidden={!scaleZoomable}
          ref={scaleRef}
          // CSS zoom (Chromium/Electron) changes layout size so `margin: 0 auto` keeps the page
          // centered and the scroll area correct — transform: scale would not.
          style={{ zoom: state.status === "pdf" ? 1 : zoom }}
        >
          {state.status === "image" ? (
            <img
              alt={target.name}
              height={state.dimensions?.height}
              onError={() => {
                if (contentGenerationRef.current !== state.generation) return;
                failRender(new Error("The image could not be decoded."));
              }}
              src={state.url}
              width={state.dimensions?.width}
            />
          ) : null}
          {state.status === "pdf" ? (
            <PdfDocumentPreview
              bytes={state.bytes}
              evidence={target.evidence}
              locationRevision={target.locationRevision}
              toolbarHost={pdfToolbarHost}
              onDocumentFailure={(error) => {
                if (contentGenerationRef.current !== state.generation) return;
                failRender(error, "document-preview.pdf");
              }}
              onLayoutReady={() => {
                if (contentGenerationRef.current !== state.generation) return;
                setPdfLayoutReady(true);
                if (autoFitRef.current) fitToWidth();
              }}
              scrollRoot={bodyRef}
              zoom={zoom}
              onFitWidth={() => {
                autoFitRef.current = true;
                fitToWidth();
              }}
              onZoomChange={(nextZoom) => {
                autoFitRef.current = false;
                setZoom(clampPreviewZoom(nextZoom));
              }}
            />
          ) : null}
          <div className="document-preview-canvas" ref={canvasHostRef} />
        </div>
      </div>
    </div>
  );
}
