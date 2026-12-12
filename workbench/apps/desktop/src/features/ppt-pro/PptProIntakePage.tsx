// Boundary: create-new PPT Pro intake UI; emits typed draft changes and never accesses Local Backend data.

import { CircleAlert, WandSparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type {
  PptProFocus,
  PptProPagePlan,
  PptProScenario,
  PptProTemplate,
} from "../../local-backend/ppt-pro/contracts";
import type { PptProDraft, PptProDraftErrors } from "./ppt-pro-model";
import { recordFailure } from "../../platform/error-diagnostics";
import { CatalystInput } from "../../ui/components/form/CatalystInput";
import { hasFileTransfer, transferredFiles } from "../../platform/file-transfer";
import { Composer } from "../composer/Composer";
import type { PptProComposerModelSelection } from "./ppt-pro-model-options";
import { PptReferenceUploader, type PptReferenceFile } from "./PptReferenceUploader";
import { PptTemplatePicker } from "./PptTemplatePicker";
import {
  appendPptProReferences,
  importPptProReferenceDrop,
  selectSupportedPptProReferences,
} from "./reference-selection";

const SCENARIOS: Array<{ value: PptProScenario; label: string }> = [
  { value: "investmentCommittee", label: "投委会汇报材料" },
  { value: "industryCompanyResearch", label: "行业与公司研究" },
  { value: "fundraisingRoadshow", label: "融资路演材料" },
  { value: "managementReport", label: "管理层汇报材料" },
  { value: "other", label: "其他" },
];

const FOCUSES: Array<{ value: PptProFocus; label: string }> = [
  { value: "technicalDetails", label: "技术细节" },
  { value: "competitiveLandscape", label: "竞争格局" },
  { value: "industryTrends", label: "行业趋势" },
  { value: "businessModel", label: "商业模式" },
  { value: "custom", label: "自定义" },
];

const PAGE_OPTIONS: Array<{ value: PptProPagePlan; label: string }> = [
  { value: { type: "range", range: "upTo10" }, label: "10 页以内" },
  { value: { type: "range", range: "from10To20" }, label: "10–20 页" },
  { value: { type: "range", range: "over20" }, label: "20 页以上" },
  { value: { type: "adaptive" }, label: "自适应" },
];

function pptProImportMessage(_error: unknown): string {
  return "未能读取文件，请确认文件可用且磁盘空间充足后重试。";
}

export function PptProIntakePage({
  available,
  modelSelection,
  busy = false,
  draft,
  errors,
  onDraftChange,
  onImportReferences,
  onLoadTemplatePreview,
  onChooseRevision,
  onPickReferences,
  onRecompileTemplate,
  onRenameTemplate,
  onRemoveTemplate,
  onReleaseReference,
  onSubmit,
  onUploadTemplate,
  templates,
  recompilePendingId = null,
  uploadPending = false,
  uploadPendingName = null,
  submissionError,
}: {
  available: boolean;
  modelSelection?: PptProComposerModelSelection;
  busy?: boolean;
  draft: PptProDraft;
  errors: PptProDraftErrors;
  onDraftChange: (draft: PptProDraft) => void;
  onImportReferences: (files: File[]) => Promise<PptReferenceFile[]>;
  onLoadTemplatePreview?: (templateId: string) => Promise<Blob>;
  onChooseRevision?: () => void;
  onPickReferences: () => Promise<PptReferenceFile[]>;
  onRecompileTemplate?: (templateId: string) => void;
  onRenameTemplate?: (templateId: string, displayName: string) => Promise<void>;
  onRemoveTemplate?: (templateId: string) => void;
  onReleaseReference?: (fileId: string) => void;
  onSubmit: (otherRequirements: string) => Promise<void>;
  onUploadTemplate?: () => void;
  templates: PptProTemplate[];
  recompilePendingId?: string | null;
  uploadPending?: boolean;
  uploadPendingName?: string | null;
  submissionError?: string | null;
}) {
  const intakeRef = useRef<HTMLElement>(null);
  const [pageInputError, setPageInputError] = useState<string | null>(null);
  const [referenceDropError, setReferenceDropError] = useState<string | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const active = useRef(true);
  const [pendingImports, setPendingImports] = useState(0);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const update = (patch: Partial<PptProDraft>) => {
    const next = { ...draftRef.current, ...patch };
    draftRef.current = next;
    onDraftChange(next);
  };
  const selectFocus = (focus: PptProFocus) => {
    update({
      focuses: draft.focuses.includes(focus)
        ? draft.focuses.filter((candidate) => candidate !== focus)
        : [...draft.focuses, focus],
    });
  };
  const referenceFiles = draft.referenceFiles;
  const hasPptxReference = draft.referenceFiles.some((file) => /\.pptx$/iu.test(file.name));
  const releaseReferences = (fileIds: string[]) => {
    for (const fileId of fileIds) onReleaseReference?.(fileId);
  };
  const addReferences = (selected: PptReferenceFile[]) => {
    update({
      referenceFiles: appendPptProReferences(draftRef.current.referenceFiles, selected, releaseReferences),
    });
  };
  const pickReferences = async () => {
    if (!available || busy) return;
    setReferenceDropError(null);
    setPendingImports((count) => count + 1);
    try {
      const selected = await onPickReferences();
      if (!active.current) { releaseReferences(selected.map((file) => file.id)); return; }
      const result = selectSupportedPptProReferences(selected, releaseReferences);
      addReferences(result.files);
      if (result.message) setReferenceDropError(result.message);
    } catch (error) {
      recordFailure("ppt-pro.references.pick", error);
      if (active.current) setReferenceDropError("无法选择参考资料，请重试。");
    } finally {
      if (active.current) setPendingImports((count) => count - 1);
    }
  };
  const dropReferences = async (files: File[]) => {
    if (!available || busy) return;
    setReferenceDropError(null);
    setPendingImports((count) => count + 1);
    try {
      const result = await importPptProReferenceDrop(files, onImportReferences, "create");
      if (!active.current) { releaseReferences((result.files ?? []).map((file) => file.id)); return; }
      if (result.files) addReferences(result.files);
      if (result.message) setReferenceDropError(result.message);
    } catch (error) {
      recordFailure("ppt-pro.references.import", error);
      if (active.current) setReferenceDropError(pptProImportMessage(error));
    } finally {
      if (active.current) setPendingImports((count) => count - 1);
    }
  };
  const validationMessages = Object.values(errors).filter(
    (message): message is string => Boolean(message),
  );

  useEffect(() => {
    if (validationMessages.length === 0) return;
    const section = intakeRef.current?.querySelector<HTMLElement>('[data-invalid="true"]');
    if (!section) return;
    section.scrollIntoView?.({ block: "center" });
    const target = section.querySelector<HTMLElement>('[aria-invalid="true"]')
      ?? section.querySelector<HTMLElement>(
        'input, textarea, button, [tabindex]:not([tabindex="-1"])',
      );
    target?.focus({ preventScroll: true });
  }, [errors]);

  return (
    <section aria-label="PPT Pro 需求定义" className="ppt-pro-intake" ref={intakeRef}>
      <header className="ppt-pro-heading">
        <p><WandSparkles aria-hidden="true" size={15} /> PPT Pro</p>
        <h1>PPT需求定义面板</h1>
        <span>选择场景、页数与模板，PPT 专家会据此开始工作</span>
      </header>
      <div className="ppt-pro-form">
        <IntakeSection
          description="选择最接近本次汇报的类型"
          error={errors.otherScenario ?? errors.scenario}
          label="应用场景"
        >
          <div className="ppt-pro-choice-row">
            {SCENARIOS.map((scenario) => (
              <button
                aria-pressed={draft.scenario === scenario.value}
                key={scenario.value}
                onClick={() => update({ scenario: scenario.value })}
                type="button"
              >
                {scenario.label}
              </button>
            ))}
          </div>
          {draft.scenario === "other" ? (
            <CatalystInput
              aria-label="具体应用场景"
              aria-invalid={Boolean(errors.otherScenario)}
              onChange={(event) => update({ otherScenario: event.target.value })}
              placeholder="请描述具体应用场景"
              value={draft.otherScenario}
            />
          ) : null}
        </IntakeSection>
        <IntakeSection
          description="选择希望 PPT 加强展开的内容，可多选"
          error={errors.customFocus}
          label="突出重点"
        >
          <div className="ppt-pro-choice-row">
            {FOCUSES.map((focus) => (
              <button
                aria-pressed={draft.focuses.includes(focus.value)}
                key={focus.value}
                onClick={() => selectFocus(focus.value)}
                type="button"
              >
                {focus.label}
              </button>
            ))}
          </div>
          {draft.focuses.includes("custom") ? (
            <CatalystInput
              aria-label="自定义重点"
              aria-invalid={Boolean(errors.customFocus)}
              onChange={(event) => update({ customFocus: event.target.value })}
              placeholder="请描述希望重点展开的内容"
              value={draft.customFocus}
            />
          ) : null}
        </IntakeSection>
        <IntakeSection
          description="设置页数范围与具体数量"
          error={pageInputError ?? errors.pages}
          label="页数"
        >
          <div className="ppt-pro-choice-row ppt-pro-pages">
            {PAGE_OPTIONS.map((option) => (
              <button
                aria-pressed={samePages(draft.pages, option.value)}
                key={option.label}
                onClick={() => {
                  setPageInputError(null);
                  update({ pages: option.value });
                }}
                type="button"
              >
                {option.label}
              </button>
            ))}
            <label className="ppt-pro-exact-pages">
              <CatalystInput
                aria-label="具体页数"
                aria-invalid={Boolean(pageInputError ?? errors.pages)}
                max={200}
                min={1}
                onChange={(event) => {
                  const raw = event.target.value;
                  const pages = Number(raw);
                  if (raw.trim() === "" || !Number.isInteger(pages) || pages < 1 || pages > 200) {
                    setPageInputError("具体页数需为 1–200 页的整数。");
                    update({ pages: { type: "exact", pages: 0 } });
                    return;
                  }
                  setPageInputError(null);
                  update({ pages: { type: "exact", pages } });
                }}
                placeholder="18"
                step={1}
                type="number"
                value={draft.pages.type === "exact" ? draft.pages.pages || "" : ""}
              />
              <span>页</span>
            </label>
          </div>
          <p className="ppt-pro-inline-note">
            1–4 页按整稿总页数；5 页及以上指正文页，默认另加封面、封底；目录、章节页仅在明确要求时另加
          </p>
        </IntakeSection>
        <IntakeSection
          description="模板决定版式与视觉，不决定内容"
          error={errors.template}
          label="模板"
        >
          <PptTemplatePicker
            onLoadPreview={onLoadTemplatePreview}
            onRecompile={onRecompileTemplate}
            onRename={onRenameTemplate}
            onRemove={onRemoveTemplate}
            onSelect={(template) => update({ template })}
            onUpload={onUploadTemplate}
            selection={draft.template}
            templates={templates}
            recompilePendingId={recompilePendingId}
            uploadPending={uploadPending}
            uploadPendingName={uploadPendingName}
          />
        </IntakeSection>
        <IntakeSection
          description="用于生成演示文稿内容，不作为版式模板"
          error={errors.content}
          label="PPT 参考资料（可选）"
        >
          <PptReferenceUploader
            files={referenceFiles}
            onDropFiles={dropReferences}
            onPick={() => void pickReferences()}
            onRemove={(id) => {
              update({
                referenceFiles: draft.referenceFiles.filter((candidate) => candidate.id !== id),
              });
              onReleaseReference?.(id);
            }}
          />
          <InlineError message={referenceDropError ?? undefined} />
        </IntakeSection>
      </div>
      {hasPptxReference && onChooseRevision ? (
        <div
          aria-label="现有 PPT 路径提示"
          className="ppt-pro-route-hint"
          role="status"
        >
          <CircleAlert aria-hidden="true" size={17} />
          <span>
            <strong>如果希望保留原稿并只修改其中几页</strong>
            <small>请使用“修改现有 PPT”；当前“从头制作”会把该 PPTX 仅作为内容参考。</small>
          </span>
          <button onClick={onChooseRevision} type="button">切换到修改现有 PPT</button>
        </div>
      ) : null}
      <div className="ppt-pro-composer"
        onDragOver={(event) => {
          if (!hasFileTransfer(event.dataTransfer)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(event) => {
          const files = transferredFiles(event.dataTransfer);
          if (files.length === 0) return;
          event.preventDefault(); event.stopPropagation();
          void dropReferences(files);
        }}
        onPaste={(event) => {
          if (event.defaultPrevented) return;
          const files = transferredFiles(event.clipboardData);
          if (files.length === 0) return;
          event.preventDefault(); event.stopPropagation();
          void dropReferences(files);
        }}
      >
        {validationMessages.length > 0 ? (
          <div className="ppt-pro-submit-hint" role="alert">
            <CircleAlert aria-hidden="true" size={17} />
            <span>
              <strong>发送前还有 {validationMessages.length} 项需要补充</strong>
              <small>{validationMessages[0]} 已为你定位到对应位置。</small>
            </span>
          </div>
        ) : submissionError ? (
          <div className="ppt-pro-submit-hint" role="alert">
            <CircleAlert aria-hidden="true" size={17} />
            <span><strong>暂时无法发送</strong><small>{submissionError}</small></span>
          </div>
        ) : null}
        <Composer
          {...modelSelection}
          controlsLocked={!available || busy}
          capabilities={[]}
          attachmentInputEnabled={false}
          disabled={!available || busy}
          submitDisabled={pendingImports > 0}
          fixedSkillLabel="PPT Pro"
          focusRevision={0}
          initialPrompt={draft.otherRequirements}
          inputLabel="其他要求"
          onPrewarm={async () => undefined}
          onPromptChange={(otherRequirements) => {
            if (busy && !otherRequirements) return;
            if (otherRequirements !== draft.otherRequirements) update({ otherRequirements });
          }}
          onSend={(otherRequirements) => onSubmit(otherRequirements)}
          showAddButton={false}
          showContext={false}
          showPermissionMode={false}
          showPlacement={false}
          showSkillPicker={false}
        />
        {pendingImports > 0 ? <p role="status">正在添加文件，请稍候…</p> : null}
        {!available ? <span className="ppt-pro-unavailable">PPT Pro 当前不可用</span> : null}
      </div>
    </section>
  );
}

function IntakeSection({
  children,
  description,
  error,
  label,
}: {
  children: React.ReactNode;
  description: string;
  error?: string;
  label: string;
}) {
  return (
    <section
      aria-label={label}
      className="ppt-pro-section"
      data-invalid={Boolean(error) || undefined}
      data-testid="ppt-pro-section"
    >
      <header><strong>{label}</strong><span>{description}</span></header>
      <div className="ppt-pro-section-content">
        {children}
        <InlineError message={error} />
      </div>
    </section>
  );
}

function InlineError({ message }: { message?: string }) {
  return message ? <p className="ppt-pro-error" role="alert">{message}</p> : null;
}

function samePages(left: PptProPagePlan, right: PptProPagePlan): boolean {
  if (left.type !== right.type) return false;
  if (left.type === "adaptive") return true;
  if (left.type === "exact" && right.type === "exact") return left.pages === right.pages;
  return left.type === "range" && right.type === "range" && left.range === right.range;
}
