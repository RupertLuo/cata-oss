// Boundary: PPT Pro revise-existing Renderer workflow; owns only ephemeral form state supplied by
// its parent and submits one typed request through the existing Local Backend callback.

import { ArrowLeft, FilePenLine, ShieldCheck } from "lucide-react";

import { hasFileTransfer, transferredFiles } from "../../platform/file-transfer";
import { Composer } from "../composer/Composer";
import type { PptProComposerModelSelection } from "./ppt-pro-model-options";
import { PptReferenceUploader, type PptReferenceFile } from "./PptReferenceUploader";

export interface PptProRevisionErrors {
  source?: string;
  references?: string;
  requirements?: string;
  start?: string;
}

export function PptProRevisionPage({
  available,
  modelSelection,
  errors,
  onBack,
  onDropReferences,
  onDropSource,
  onPickReferences,
  onPickSource,
  onRemoveReference,
  onRemoveSource,
  onRequirementsChange,
  onSubmit,
  preparing,
  importing = false,
  references,
  requirements,
  source,
}: {
  available: boolean;
  modelSelection?: PptProComposerModelSelection;
  errors: PptProRevisionErrors;
  onBack: () => void;
  onDropReferences: (files: File[]) => void | Promise<void>;
  onDropSource: (files: File[]) => void | Promise<void>;
  onPickReferences: () => void;
  onPickSource: () => void;
  onRemoveReference: (id: string) => void;
  onRemoveSource: () => void;
  onRequirementsChange: (value: string) => void;
  onSubmit: (requirements: string) => Promise<void>;
  preparing: boolean;
  importing?: boolean;
  references: PptReferenceFile[];
  requirements: string;
  source: PptReferenceFile | null;
}) {
  return (
    <section aria-label="修改现有 PPT" className="ppt-pro-intake ppt-pro-revision">
      <button className="ppt-pro-back" onClick={onBack} type="button">
        <ArrowLeft aria-hidden="true" size={15} /> 返回
      </button>
      <header className="ppt-pro-heading">
        <p><FilePenLine aria-hidden="true" size={15} /> PPT Pro</p>
        <h1>修改现有 PPT</h1>
        <span>上传原稿并说明要改的页面，无需重新选择场景、页数或风格</span>
      </header>

      <div className="ppt-pro-form">
        <section aria-label="原始 PPT" className="ppt-pro-section">
          <header>
            <strong>原始 PPT</strong>
            <span>必填，仅支持 PPTX；系统会复制原稿，<br />不修改本地文件</span>
          </header>
          <div className="ppt-pro-section-content">
            <PptReferenceUploader
              files={source ? [source] : []}
              helperText="选择需要微调的 PPTX 原稿"
              onDropFiles={onDropSource}
              onPick={onPickSource}
              onRemove={onRemoveSource}
              uploadLabel={source ? "重新选择原始 PPT" : "上传原始 PPT"}
            />
            {errors.source ? <p className="ppt-pro-error" role="alert">{errors.source}</p> : null}
          </div>
        </section>
        <section aria-label="补充资料" className="ppt-pro-section">
          <header><strong>补充资料（选填）</strong><span>仅在修改涉及新增事实、数字或图表时添加</span></header>
          <div className="ppt-pro-section-content">
            <PptReferenceUploader
              files={references}
              onDropFiles={onDropReferences}
              onPick={onPickReferences}
              onRemove={onRemoveReference}
            />
            {errors.references ? (
              <p className="ppt-pro-error" role="alert">{errors.references}</p>
            ) : null}
          </div>
        </section>
        <aside className="ppt-pro-revision-contract">
          <ShieldCheck aria-hidden="true" size={18} />
          <div>
            <strong>默认继承原稿设计合同</strong>
            <span>画风、字体、颜色、版式与信息密度以原稿为准；未涉及页面保持不变，同时修正明显错误、溢出或低质量问题。</span>
          </div>
        </aside>
      </div>

      <div className="ppt-pro-composer ppt-pro-revision-composer"
        onDragOver={(event) => {
          if (!hasFileTransfer(event.dataTransfer)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(event) => {
          const files = transferredFiles(event.dataTransfer);
          if (files.length === 0) return;
          event.preventDefault(); event.stopPropagation();
          void onDropReferences(files);
        }}
        onPaste={(event) => {
          if (event.defaultPrevented) return;
          const files = transferredFiles(event.clipboardData);
          if (files.length === 0) return;
          event.preventDefault(); event.stopPropagation();
          void onDropReferences(files);
        }}
      >
        <Composer
          {...modelSelection}
          controlsLocked={!available || preparing}
          capabilities={[]}
          attachmentInputEnabled={false}
          disabled={!available || preparing}
          submitDisabled={importing}
          fixedSkillLabel="PPT Pro"
          focusRevision={0}
          initialPrompt={requirements}
          inputLabel="修改要求"
          onPrewarm={async () => undefined}
          onPromptChange={onRequirementsChange}
          onSend={(nextRequirements) => onSubmit(nextRequirements)}
          showAddButton={false}
          showContext={false}
          showPermissionMode={false}
          showPlacement={false}
          showSkillPicker={false}
        />
        {errors.requirements ? (
          <p className="ppt-pro-error" role="alert">{errors.requirements}</p>
        ) : null}
        {errors.start ? <p className="ppt-pro-error" role="alert">{errors.start}</p> : null}
        {importing ? <p role="status">正在添加文件，请稍候…</p> : null}
        {preparing ? (
          <p className="ppt-pro-preparing" role="status">正在检查并准备原稿，请稍候…</p>
        ) : null}
        {!available ? <span className="ppt-pro-unavailable">PPT Pro 当前不可用</span> : null}
      </div>
    </section>
  );
}
