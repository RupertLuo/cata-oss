import { CatalystPopover } from "../../ui/components/popover/CatalystPopover";
import { useEffect, useRef, useState } from "react";
import { LayoutTemplate, Upload, ChevronDown } from "lucide-react";
import type { TurnAttachment } from "../../local-backend/contracts";
import type {
  PptProFile,
  PptProTemplate,
  PptProTemplateImportRequest,
} from "../../local-backend/ppt-pro/contracts";
import { PptTemplatePreview } from "./PptTemplatePreview";
import { usePptProTemplatePolling } from "./usePptProTemplatePolling";
import {
  pickPptProFiles,
  releasePptProFile,
} from "../../platform/ppt-pro-file-import";
import {
  recordBestEffortFailure,
  recordFailure,
} from "../../platform/error-diagnostics";
import "./DeliveryTemplatePicker.css";

export interface DeliveryTemplateChoice {
  instruction: string;
  attachment?: TurnAttachment;
}
export interface DeliveryTemplateCatalog {
  listPptTemplates(): Promise<PptProTemplate[]>;
  loadPptTemplatePreview?(templateId: string): Promise<Blob>;
  importPptTemplate?(
    request: PptProTemplateImportRequest,
  ): Promise<PptProTemplate>;
  recompilePptTemplate?(templateId: string): Promise<PptProTemplate>;
}
const emptyTemplateList = async (): Promise<PptProTemplate[]> => [];
export function localTemplateChoice(
  format: "docx" | "xlsx",
  files: TurnAttachment[],
): DeliveryTemplateChoice {
  if (
    files.length !== 1 ||
    files[0].entryKind === "directory" ||
    !files[0].path.toLowerCase().endsWith(`.${format}`)
  )
    throw new Error(`请选择一个 ${format.toUpperCase()} 模板文件。`);
  const attachment = files[0];
  return {
    attachment,
    instruction: `交付模板：${format === "docx" ? "Word" : "Excel"}\n使用附件 ${JSON.stringify(attachment.name)} 作为模板，先验证原文件并检查其结构，再填写内容。保留模板样式${format === "xlsx" ? "、工作表、公式和单元格格式；重算并核验公式" : "、标题层级、页眉页脚和表格结构"}。输出可编辑的 .${format} 文件并保留数据来源。原模板文件名与 SHA-256 记录在产物元数据或随附的溯源文件中，正文仅保留易读的来源说明；另存新文件，勿覆盖模板。`,
  };
}
export function pptTemplateChoice(
  template?: PptProTemplate,
  surface: "auto" | "light" | "dark" = "auto",
): DeliveryTemplateChoice {
  if (template && template.status !== "ready")
    throw new Error("该模板尚未准备好。");
  return {
    instruction: `交付模板：PPT Pro\n${template ? `已选择 ${JSON.stringify(template.displayName)}；templateId=${JSON.stringify(template.id)}；sourceSha256=${template.sourceSha256}。` : `使用${{ auto: "智能设计", light: "默认白色", dark: "默认黑色" }[surface]}；template=${JSON.stringify({ type: "smartDesign", surface })}。`}\n请沿用当前对话材料和所选模板，创建可编辑的 PPTX 文件。`,
  };
}
export function DeliveryTemplatePicker({
  catalog,
  pickFiles,
  onSelect,
  disabled,
}: {
  catalog?: DeliveryTemplateCatalog;
  pickFiles(): Promise<TurnAttachment[]>;
  onSelect(choice: DeliveryTemplateChoice): void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false),
    [format, setFormat] = useState<"docx" | "xlsx" | "pptx">("pptx");
  const [templates, setTemplates] = useState<PptProTemplate[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const generation = useRef(0),
    root = useRef<HTMLDivElement>(null);
  const mutationPending = useRef(false);
  const templateMutationRevision = useRef(0);
  const pendingSelectionId = useRef<string | null>(null);
  const [mutationLabel, setMutationLabel] = useState<string | null>(null);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const compilingSignature = templates
    .filter((template) => template.status === "compiling")
    .map((template) => template.id)
    .sort()
    .join("|");
  usePptProTemplatePolling({
    active: open && format === "pptx" && Boolean(compilingSignature) && !busy,
    compilingSignature,
    listTemplates: catalog?.listPptTemplates ?? emptyTemplateList,
    pendingSelectionId,
    templateMutationRevision,
    setTemplates,
    setUploadError: setError,
  });
  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );
  useEffect(() => {
    if (!open || format !== "pptx" || !catalog) return;
    const current = ++generation.current;
    setBusy(true);
    setError(null);
    setMutationLabel(null);
    void catalog
      .listPptTemplates()
      .then((value) => {
        if (current === generation.current) setTemplates(value);
      })
      .catch(() => {
        if (current === generation.current)
          setError("模板列表暂不可用，请重试。");
      })
      .finally(() => {
        if (current === generation.current) setBusy(false);
      });
    return () => {
      generation.current += 1;
    };
  }, [open, format, catalog?.listPptTemplates, refreshRevision]);
  function choose(choice: DeliveryTemplateChoice) {
    onSelect(choice);
    setOpen(false);
  }
  async function pick() {
    if (format === "pptx") return;
    const current = ++generation.current;
    setBusy(true);
    setError(null);
    try {
      const files = await pickFiles();
      if (current !== generation.current || !files.length) return;
      choose(localTemplateChoice(format, files));
    } catch (error) {
      if (current === generation.current)
        setError(error instanceof Error ? error.message : "无法添加模板。");
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  async function importOrRecompile(templateId?: string) {
    if (mutationPending.current || !catalog || busy) return;
    if (templateId ? !catalog.recompilePptTemplate : !catalog.importPptTemplate)
      return;
    mutationPending.current = true;
    templateMutationRevision.current += 1;
    const current = ++generation.current;
    setBusy(true);
    setError(null);
    setMutationLabel(
      templateId ? "正在提交重新解析…" : "请在系统文件窗口中选择 PPTX 模板…",
    );
    let selected: PptProFile[] = [];
    try {
      let template: PptProTemplate;
      if (templateId) {
        template = await catalog.recompilePptTemplate!(templateId);
      } else {
        selected = await pickPptProFiles("template");
        if (current !== generation.current || !selected.length) return;
        if (
          selected.length !== 1 ||
          !selected[0].name.toLowerCase().endsWith(".pptx")
        ) {
          setError("请选择一个 PPTX 模板文件。");
          return;
        }
        setMutationLabel(`正在上传 ${selected[0].name}…`);
        template = await catalog.importPptTemplate!({
          fileId: selected[0].id,
          displayName: selected[0].name.replace(/\.pptx$/iu, ""),
        });
      }
      templateMutationRevision.current += 1;
      if (current !== generation.current) return;
      setTemplates((templates) => [
        template,
        ...templates.filter((item) => item.id !== template.id),
      ]);
      // Keep the panel open for preview and explicit selection after compilation.
    } catch (error) {
      recordFailure("delivery-template.ppt.import-or-recompile", error);
      if (current === generation.current)
        setError("模板上传或解析失败，请检查 PPTX 后重试。");
    } finally {
      for (const file of selected) {
        // error-policy: best-effort staging cleanup cannot replace the visible import result
        void releasePptProFile(file.id).catch((error) =>
          recordBestEffortFailure("ppt-pro.file.release", error),
        );
      }
      mutationPending.current = false;
      if (current === generation.current) {
        setBusy(false);
        setMutationLabel(null);
      }
    }
  }
  return (
    <CatalystPopover.Root open={open} onOpenChange={setOpen}>
      <div className="delivery-templates" ref={root}>
        <CatalystPopover.Trigger
          className="delivery-templates__trigger"
          disabled={disabled}
          aria-expanded={open}
        >
          <LayoutTemplate size={14} />
          <span className="delivery-templates__label">模板</span>
          <ChevronDown size={12} />
        </CatalystPopover.Trigger>
        <CatalystPopover.Portal>
          <CatalystPopover.Positioner
            align="start"
            side="top"
            sideOffset={10}
            collisionPadding={12}
          >
            <CatalystPopover.Popup
              className="delivery-templates__popup"
              role="dialog"
              aria-label="选择交付模板"
            >
              <strong>选择交付模板</strong>
              <div
                className="delivery-templates__formats"
                role="group"
                aria-label="文件格式"
              >
                {(["docx", "xlsx", "pptx"] as const).map((kind) => (
                  <button
                    type="button"
                    key={kind}
                    aria-pressed={kind === format}
                    disabled={busy}
                    onClick={() => {
                      setFormat(kind);
                      setError(null);
                    }}
                  >
                    {{ docx: "Word", xlsx: "Excel", pptx: "PPT" }[kind]}
                  </button>
                ))}
              </div>
              {format === "pptx" ? (
                <>
                  <button
                    type="button"
                    className="delivery-templates__upload"
                    disabled={busy || !catalog?.importPptTemplate}
                    onClick={() => void importOrRecompile()}
                  >
                    <Upload size={15} />
                    上传 PPTX 模板
                  </button>
                  <p>上传常用演示文稿，解析后保存为个人模板，可预览后选择。</p>
                  <div
                    className="delivery-templates__designs"
                    role="group"
                    aria-label="默认 PPT 设计"
                  >
                    {(["auto", "light", "dark"] as const).map((surface) => (
                      <button
                        key={surface}
                        type="button"
                        className="delivery-templates__design"
                        disabled={busy || !catalog}
                        onClick={() =>
                          choose(pptTemplateChoice(undefined, surface))
                        }
                      >
                        <span
                          className={`delivery-templates__swatch delivery-templates__swatch--${surface}`}
                          aria-hidden="true"
                        >
                          <span />
                          <span />
                        </span>
                        {
                          {
                            auto: "智能设计",
                            light: "默认白色",
                            dark: "默认黑色",
                          }[surface]
                        }
                      </button>
                    ))}
                  </div>
                  <div
                    className="delivery-templates__catalog"
                    aria-label="PPT 模板"
                  >
                    {templates.map((template) => (
                      <div key={`${template.id}:${template.sourceSha256}`}>
                        <button
                          type="button"
                          className="delivery-templates__entry delivery-templates__template"
                          aria-label={`选择模板 ${template.displayName}`}
                          disabled={busy || template.status !== "ready"}
                          onClick={() => choose(pptTemplateChoice(template))}
                        >
                          <PptTemplatePreview
                            loadPreview={catalog?.loadPptTemplatePreview}
                            ready={template.status === "ready"}
                            templateId={template.id}
                            version={template.sourceSha256}
                          />
                          <span className="delivery-templates__metadata">
                            <strong>{template.displayName}</strong>
                            <small>
                              {template.kind === "personal"
                                ? "个人模板"
                                : "内置模板"}{" "}
                              ·{" "}
                              {
                                {
                                  ready: "可用",
                                  compiling: "正在解析",
                                  needsCompile: "需要解析",
                                  invalid: "解析失败",
                                }[template.status]
                              }
                            </small>
                            <small>
                              {template.availableRoles.length
                                ? `可用页型：${template.availableRoles.map((role) => ({ cover: "封面", body: "正文", toc: "目录", section: "章节", ending: "结束页" })[role]).join(" · ")}`
                                : "页型待解析"}
                            </small>
                            <small
                              title={`原文件 SHA-256：${template.sourceSha256}${template.compilerVersion ? `；解析版本：${template.compilerVersion}` : ""}`}
                            >
                              版本 {template.sourceSha256.slice(0, 12)}
                            </small>
                          </span>
                        </button>
                        {(template.status === "invalid" ||
                          template.status === "needsCompile") &&
                        catalog?.recompilePptTemplate ? (
                          <button
                            type="button"
                            className="delivery-templates__retry"
                            disabled={busy}
                            aria-label={`重新解析模板 ${template.displayName}`}
                            onClick={() => void importOrRecompile(template.id)}
                          >
                            重新解析
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="delivery-templates__upload"
                    disabled={busy}
                    onClick={() => void pick()}
                  >
                    <Upload size={15} />
                    选择本地 {format.toUpperCase()} 模板
                  </button>
                  <p>
                    保留原模板结构，生成可编辑的新文件。模板会作为本次对话附件加入。
                  </p>
                </>
              )}
              {busy ? (
                <p role="status">{mutationLabel ?? "正在读取模板…"}</p>
              ) : null}
              {!busy && format === "pptx" && compilingSignature ? (
                <p role="status">正在解析模板，可关闭面板，稍后回来查看。</p>
              ) : null}
              {error ? <p role="alert">{error}</p> : null}
              {format === "pptx" && catalog ? (
                <button
                  type="button"
                  className="delivery-templates__retry"
                  disabled={busy}
                  onClick={() => {
                    setMutationLabel(null);
                    setRefreshRevision((value) => value + 1);
                  }}
                >
                  刷新模板
                </button>
              ) : null}
            </CatalystPopover.Popup>
          </CatalystPopover.Positioner>
        </CatalystPopover.Portal>
      </div>
    </CatalystPopover.Root>
  );
}
