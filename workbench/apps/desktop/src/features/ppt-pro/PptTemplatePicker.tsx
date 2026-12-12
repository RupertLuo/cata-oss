// Boundary: PPT Pro template-selection UI; emits typed intent and never accesses files or Local Backend.

import { Check, Plus, Presentation, RefreshCw, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";

import type {
  PptProTemplate,
  PptProTemplateSelection,
} from "../../local-backend/ppt-pro/contracts";
import { recordFailure } from "../../platform/error-diagnostics";
import { PptTemplateEntry, type PptTemplateRename } from "./PptTemplateEntry";

export function PptTemplatePicker({
  onRemove,
  onLoadPreview,
  onRecompile,
  onRename,
  onSelect,
  onUpload,
  selection,
  templates,
  recompilePendingId = null,
  uploadPending = false,
  uploadPendingName = null,
}: {
  onRemove?: (templateId: string) => void;
  onLoadPreview?: (templateId: string) => Promise<Blob>;
  onRecompile?: (templateId: string) => void;
  onRename?: (templateId: string, displayName: string) => Promise<void>;
  onSelect: (selection: PptProTemplateSelection) => void;
  onUpload?: () => void;
  selection: PptProTemplateSelection;
  templates: PptProTemplate[];
  recompilePendingId?: string | null;
  uploadPending?: boolean;
  uploadPendingName?: string | null;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [renamePending, setRenamePending] = useState(false);
  const [renameError, setRenameError] = useState(false);
  const personal = useMemo(
    () => templates.filter((template) => template.kind === "personal"),
    [templates],
  );
  const surface = selection.type === "smartDesign" ? selection.surface : "auto";
  const selectSurface = (next: "light" | "dark") => {
    onSelect({
      type: "smartDesign",
      surface: selection.type === "smartDesign" && surface === next ? "auto" : next,
    });
  };

  const rename: PptTemplateRename = {
    enabled: onRename !== undefined,
    editingId,
    name: editingName,
    pending: renamePending,
    error: renameError,
    start(template) {
      setEditingId(template.id);
      setEditingName(template.displayName);
      setRenameError(false);
    },
    change(name) {
      setEditingName(name);
      setRenameError(false);
    },
    cancel() {
      setEditingId(null);
      setRenameError(false);
    },
    submit(template) {
      if (!onRename) return;
      const displayName = editingName.trim();
      if (!displayName || displayName.length > 120 || renamePending) return;
      setRenamePending(true);
      setRenameError(false);
      void onRename(template.id, displayName)
        .then(() => setEditingId(null))
        .catch((error) => {
          recordFailure("ppt-pro.template.rename", error);
          setRenameError(true);
        })
        .finally(() => setRenamePending(false));
    },
  };

  return (
    <div className="ppt-pro-template-picker">
      <div className="ppt-pro-template-strip">
        <div className="ppt-pro-template-entry ppt-pro-smart-design-entry">
          <button
            aria-pressed={selection.type === "smartDesign"}
            className="ppt-pro-template-card ppt-pro-smart-design"
            onClick={() => onSelect({ type: "smartDesign", surface: "auto" })}
            type="button"
          >
            <span className="ppt-pro-smart-design-mark"><Sparkles size={21} /></span>
            <strong>智能设计</strong>
            <small>{surface === "auto" ? "自动选择正文基调" : surface === "light" ? "白底" : "深底"}</small>
            {selection.type === "smartDesign" ? <Check className="ppt-pro-check" size={15} /> : null}
          </button>
          <div aria-label="正文基调（可不选）" className="ppt-pro-surface-options" role="group">
            <button
              aria-pressed={selection.type === "smartDesign" && surface === "light"}
              onClick={() => selectSurface("light")}
              type="button"
            >
              白底
            </button>
            <button
              aria-pressed={selection.type === "smartDesign" && surface === "dark"}
              onClick={() => selectSurface("dark")}
              type="button"
            >
              深底
            </button>
          </div>
        </div>
        {personal.map((template) => (
          <PptTemplateEntry
            key={template.id}
            onLoadPreview={onLoadPreview}
            onRecompile={onRecompile}
            onRemove={onRemove}
            onSelect={onSelect}
            recompilePendingId={recompilePendingId}
            rename={rename}
            selection={selection}
            template={template}
          />
        ))}
        {onUpload && uploadPending ? (
          <div className="ppt-pro-template-entry" role="status">
            <button
              aria-label={`${uploadPendingName ?? "PPTX 模板"}${uploadPendingName
                ? "正在上传"
                : "正在接收文件"}`}
              className="ppt-pro-template-card"
              disabled
              type="button"
            >
              <span className="ppt-pro-personal-template-mark">
                <Presentation aria-hidden="true" size={25} />
                <small aria-hidden="true">PPTX</small>
              </span>
              <strong>{uploadPendingName ?? "PPTX 模板"}</strong>
            </button>
            <div className="ppt-pro-template-action">
              <span
                aria-label={uploadPendingName ? `${uploadPendingName}正在上传` : "正在接收模板文件"}
                className="ppt-pro-template-progress"
                role="status"
              >
                <RefreshCw aria-hidden="true" size={13} />
                {uploadPendingName ? "正在上传…" : "正在接收文件…"}
              </span>
            </div>
          </div>
        ) : onUpload ? (
          <button
            className="ppt-pro-upload-template"
            onClick={onUpload}
            type="button"
          >
            <Plus aria-hidden="true" size={21} />
            <span>上传 PPTX 模板</span>
          </button>
        ) : null}
      </div>
      <p className="ppt-pro-inline-note">上传常用PPT将自动解析为PPT模板，首次解析通常在2分钟内完成</p>
    </div>
  );
}
