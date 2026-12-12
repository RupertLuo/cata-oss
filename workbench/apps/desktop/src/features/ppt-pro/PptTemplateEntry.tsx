// Boundary: a personal PPT template entry; the picker owns the single shared rename session.

import { Check, Pencil, RefreshCw, Trash2, X } from "lucide-react";

import type {
  PptProTemplate,
  PptProTemplateSelection,
} from "../../local-backend/ppt-pro/contracts";
import { CatalystButton } from "../../ui/components/actions/CatalystButton";
import { CatalystIconButton } from "../../ui/components/actions/CatalystIconButton";
import { CatalystInput } from "../../ui/components/form/CatalystInput";
import { PptTemplatePreview } from "../delivery-templates/PptTemplatePreview";

export interface PptTemplateRename {
  enabled: boolean;
  editingId: string | null;
  name: string;
  pending: boolean;
  error: boolean;
  start(template: PptProTemplate): void;
  change(name: string): void;
  cancel(): void;
  submit(template: PptProTemplate): void;
}

export function PptTemplateEntry({
  template,
  selection,
  rename,
  onSelect,
  onLoadPreview,
  onRemove,
  onRecompile,
  recompilePendingId,
}: {
  template: PptProTemplate;
  selection: PptProTemplateSelection;
  rename: PptTemplateRename;
  onSelect(selection: PptProTemplateSelection): void;
  onLoadPreview?: (templateId: string) => Promise<Blob>;
  onRemove?: (templateId: string) => void;
  onRecompile?: (templateId: string) => void;
  recompilePendingId: string | null;
}) {
  const ready = template.status === "ready";
  const editing = rename.editingId === template.id;
  const statusLabel =
    template.status === "compiling"
      ? "解析中…"
      : template.status === "needsCompile"
        ? "解析失败，请重试"
        : "模板无效";
  const selected =
    ready &&
    selection.type === "template" &&
    selection.templateId === template.id;
  return (
    <div className="ppt-pro-template-entry">
      <button
        aria-label={ready ? undefined : `${template.displayName}${statusLabel}`}
        aria-pressed={selected}
        className="ppt-pro-template-card"
        disabled={!ready}
        data-editing={editing}
        onClick={() => onSelect({ type: "template", templateId: template.id })}
        type="button"
      >
        <PptTemplatePreview
          loadPreview={onLoadPreview}
          ready={ready}
          templateId={template.id}
          version={template.sourceSha256}
        />
        {!editing ? <strong>{template.displayName}</strong> : null}
        {!ready && template.status !== "compiling" ? (
          <small className="ppt-pro-template-status">{statusLabel}</small>
        ) : null}
        {selected ? <Check className="ppt-pro-check" size={15} /> : null}
      </button>
      {editing && rename.enabled ? (
        <form
          className="ppt-pro-template-rename"
          data-error={rename.error}
          onSubmit={(event) => {
            event.preventDefault();
            rename.submit(template);
          }}
        >
          <CatalystInput
            aria-label={`模板名称 ${template.displayName}`}
            autoFocus
            disabled={rename.pending}
            maxLength={120}
            onChange={(event) => {
              rename.change(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                rename.cancel();
              }
            }}
            value={rename.name}
          />
          <CatalystIconButton
            aria-label={`确认重命名 ${template.displayName}`}
            disabled={!rename.name.trim() || rename.pending}
            type="submit"
          >
            <Check aria-hidden="true" size={13} />
          </CatalystIconButton>
          <CatalystIconButton
            aria-label={`取消重命名 ${template.displayName}`}
            disabled={rename.pending}
            onClick={() => {
              rename.cancel();
            }}
            type="button"
          >
            <X aria-hidden="true" size={13} />
          </CatalystIconButton>
          {rename.error ? <span role="alert">改名失败</span> : null}
        </form>
      ) : null}
      {ready && rename.enabled && !editing ? (
        <CatalystIconButton
          aria-label={`重命名模板 ${template.displayName}`}
          className="ppt-pro-template-rename-trigger"
          onClick={() => {
            rename.start(template);
          }}
          type="button"
        >
          <Pencil aria-hidden="true" size={13} />
        </CatalystIconButton>
      ) : null}
      {onRemove ? (
        <CatalystIconButton
          aria-label={`移除模板 ${template.displayName}`}
          className="ppt-pro-template-remove"
          onClick={() => onRemove(template.id)}
          type="button"
        >
          <Trash2 aria-hidden="true" size={14} />
        </CatalystIconButton>
      ) : null}
      {!ready ? (
        <div className="ppt-pro-template-action">
          {template.status === "compiling" ||
          recompilePendingId === template.id ? (
            <span
              aria-label={`${template.displayName}正在解析`}
              className="ppt-pro-template-progress"
              role="status"
            >
              <RefreshCw aria-hidden="true" size={13} />
              解析中…
            </span>
          ) : onRecompile ? (
            <CatalystButton
              aria-label={`重新解析模板 ${template.displayName}`}
              className="ppt-pro-template-recompile"
              disabled={recompilePendingId !== null}
              onClick={() => onRecompile(template.id)}
              type="button"
              variant="secondary"
            >
              <RefreshCw aria-hidden="true" size={13} />
              重新解析
            </CatalystButton>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
